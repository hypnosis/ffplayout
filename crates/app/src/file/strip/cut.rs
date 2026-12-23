//! Cuts key frames out of a video with `ffmpeg`, in separate low-priority processes.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde::Deserialize;
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

use super::Sheet;

const MAX_FRAMES: u32 = 100;
/// Frames closer than this look the same, so short videos get fewer of them.
const MIN_STEP_SECONDS: f64 = 0.5;
/// Frames fit into a square of this size and keep their shape.
const FRAME_SIDE: u32 = 240;
const BYTES_PER_PIXEL: usize = 3;
const MAX_COLUMNS: u32 = 10;
const PROCESS_LIMIT: Duration = Duration::from_secs(20);
/// A video whose beginning cannot be read is given up without trying every position.
const MAX_FIRST_MISSES: u32 = 3;
/// From this height on, browsers assume BT.709 colors unless the file describes them completely.
const HD_HEIGHT: u32 = 720;
/// Containers with the media inside. Playlist formats could open other files.
const FORMATS: &str = "mov,matroska,mpegts,avi,flv,mpeg,mxf,asf,ogg";

#[cfg(target_os = "linux")]
const LOW_PRIORITY: &[&str] = &["nice", "-n", "19", "ionice", "-c", "3"];
#[cfg(not(target_os = "linux"))]
const LOW_PRIORITY: &[&str] = &["nice", "-n", "19"];

static TIME_BASE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"config in time_base: (\d+)/(\d+)").expect("valid pattern"));
static FRAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r" pts:\s*(-?\d+) .* s:(\d+)x(\d+) ").expect("valid pattern"));

#[derive(Deserialize)]
struct Probe {
    #[serde(default)]
    streams: Vec<ProbeStream>,
    format: ProbeFormat,
}

#[derive(Deserialize)]
struct ProbeStream {
    height: u32,
    color_space: Option<String>,
    color_transfer: Option<String>,
    color_primaries: Option<String>,
}

#[derive(Deserialize)]
struct ProbeFormat {
    duration: Option<String>,
    start_time: Option<String>,
}

struct Video {
    /// Path with the protocol, so that no file name is taken for an option or an URL.
    input: String,
    duration: f64,
    /// Added to file timestamps to get player time: players start at zero when the file starts below it.
    shift: f64,
    color_matrix: &'static str,
}

#[derive(Debug, PartialEq)]
struct FrameInfo {
    time: f64,
    width: u32,
    height: u32,
}

/// Collects up to `MAX_FRAMES` different key frames spread evenly over the video.
pub(super) async fn cut(path: PathBuf) -> Result<Sheet> {
    let video = probe(&path).await?;
    let count = ((video.duration / MIN_STEP_SECONDS).ceil() as u32).clamp(1, MAX_FRAMES);
    let mut times: Vec<f64> = Vec::new();
    let mut pixels = Vec::new();
    let mut size = None;
    let mut misses = 0;

    for index in 0..count {
        let position = video.duration * f64::from(index) / f64::from(count);
        let (info, frame) = match read_frame(&video, position).await {
            Ok(frame) => frame,
            Err(error) => {
                misses += 1;

                if times.is_empty() && misses == MAX_FIRST_MISSES {
                    return Err(error);
                }

                continue;
            }
        };

        // Several positions can share one key frame, and the picture size can change midway.
        if times.last().is_some_and(|last| info.time <= *last)
            || *size.get_or_insert((info.width, info.height)) != (info.width, info.height)
        {
            continue;
        }

        times.push(info.time);
        pixels.extend(frame);
    }

    let (width, height) = size.context("no readable frames")?;
    let columns = MAX_COLUMNS.min(times.len() as u32);
    let rows = (times.len() as u32).div_ceil(columns);
    let picture = join_frames(pixels, (width, height), (columns, rows)).await?;

    Ok(Sheet {
        picture,
        columns,
        width,
        height,
        times,
    })
}

async fn probe(path: &Path) -> Result<Video> {
    let input = format!("file:{}", path.to_str().context("path is not UTF-8")?);
    let mut command = low_priority("ffprobe");

    command.args(["-v", "error", "-protocol_whitelist", "file"]);
    command.args(["-format_whitelist", FORMATS, "-select_streams", "V:0"]);
    command.args([
        "-show_entries",
        "stream=height,color_space,color_transfer,color_primaries:format=duration,start_time",
    ]);
    command.args(["-of", "json", "-i", &input]);

    let (output, _) = run(command, Vec::new()).await?;

    describe(input, serde_json::from_slice(&output)?)
}

fn describe(input: String, probe: Probe) -> Result<Video> {
    let seconds = |value: Option<String>| value.and_then(|value| value.parse::<f64>().ok());
    let stream = probe.streams.first().context("no video stream")?;
    let duration = seconds(probe.format.duration).unwrap_or_default();
    let has_full_color = [
        &stream.color_space,
        &stream.color_transfer,
        &stream.color_primaries,
    ]
    .into_iter()
    .all(|name| name.as_ref().is_some_and(|name| name != "unknown"));

    ensure!(
        duration.is_finite() && duration > 0.0,
        "video length is unknown"
    );

    Ok(Video {
        input,
        duration,
        shift: -seconds(probe.format.start_time)
            .unwrap_or_default()
            .min(0.0),
        color_matrix: if has_full_color {
            "auto"
        } else if stream.height < HD_HEIGHT {
            "bt601"
        } else {
            "bt709"
        },
    })
}

/// Reads the key frame at or before `position` as raw RGB pixels.
async fn read_frame(video: &Video, position: f64) -> Result<(FrameInfo, Vec<u8>)> {
    let filter = format!(
        "scale=w='2*round(min({FRAME_SIDE},{FRAME_SIDE}*dar)/2)'\
         :h='2*round(min({FRAME_SIDE},{FRAME_SIDE}/dar)/2)'\
         :in_color_matrix={},format=rgb24,showinfo=checksum=0",
        video.color_matrix
    );
    let mut command = low_priority("ffmpeg");

    command.args(["-hide_banner", "-nostats", "-nostdin", "-loglevel", "info"]);
    command.args(["-protocol_whitelist", "file", "-format_whitelist", FORMATS]);
    command.args(["-threads", "1", "-skip_frame", "nokey"]);
    command.args(["-noaccurate_seek", "-copyts"]);
    command.args(["-ss", &format!("{position:.3}"), "-i", &video.input]);
    command.args(["-map", "0:V:0", "-frames:v", "1", "-filter_threads", "1"]);
    command.args(["-vf", &filter, "-fps_mode", "passthrough"]);
    command.args(["-f", "rawvideo", "pipe:1"]);

    let (pixels, log) = run(command, Vec::new()).await?;
    let mut info = parse_frame(&log).context("no frame at this position")?;

    ensure!(
        pixels.len() == info.width as usize * info.height as usize * BYTES_PER_PIXEL,
        "incomplete frame"
    );
    info.time += video.shift;

    Ok((info, pixels))
}

fn parse_frame(log: &str) -> Option<FrameInfo> {
    let mut lines = log.lines().filter(|line| line.contains("showinfo"));
    let base = lines.find_map(|line| TIME_BASE.captures(line))?;
    let frame = lines.find_map(|line| FRAME.captures(line))?;
    let number = |text: &str| text.parse::<f64>().ok();
    let seconds = number(&frame[1])? * number(&base[1])? / number(&base[2])?;

    Some(FrameInfo {
        // Rounded up: a player that seeks even slightly before the frame shows the previous one.
        // Adding zero turns -0.0 into 0.0.
        time: (seconds * 1e6 - 1e-3).ceil() / 1e6 + 0.0,
        width: frame[2].parse().ok()?,
        height: frame[3].parse().ok()?,
    })
}

async fn join_frames(
    pixels: Vec<u8>,
    (width, height): (u32, u32),
    (columns, rows): (u32, u32),
) -> Result<Vec<u8>> {
    let mut command = low_priority("ffmpeg");

    command.args(["-v", "error", "-threads", "1", "-f", "rawvideo"]);
    command.args(["-pixel_format", "rgb24", "-framerate", "1"]);
    command.args(["-video_size", &format!("{width}x{height}"), "-i", "pipe:0"]);
    command.args(["-vf", &format!("tile={columns}x{rows}"), "-frames:v", "1"]);
    // Full color resolution keeps neighboring frames from bleeding into each other.
    command.args(["-pix_fmt", "yuvj444p", "-q:v", "5", "-threads", "1"]);
    command.args(["-f", "mjpeg", "pipe:1"]);

    let (picture, _) = run(command, pixels).await?;

    ensure!(!picture.is_empty(), "empty picture");

    Ok(picture)
}

fn low_priority(program: &str) -> Command {
    let mut command = Command::new(LOW_PRIORITY[0]);

    command.args(&LOW_PRIORITY[1..]).arg(program);

    command
}

/// Returns the standard output and the log. A process over the time limit is killed.
async fn run(mut command: Command, input: Vec<u8>) -> Result<(Vec<u8>, String)> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut stdin = child.stdin.take().context("no process input")?;
    let feed = async move {
        // A process that stops reading early reports the reason itself.
        let _ = stdin.write_all(&input).await;
    };
    let (output, ()) = timeout(PROCESS_LIMIT, async {
        tokio::join!(child.wait_with_output(), feed)
    })
    .await
    .context("time limit reached")?;
    let output = output?;
    let log = String::from_utf8_lossy(&output.stderr).into_owned();

    if !output.status.success() {
        bail!("{}", log.lines().last().unwrap_or("unknown error"));
    }

    Ok((output.stdout, log))
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOG: &str = "\
        title: showinfo pts: 1 s:9x9 \n\
        [Parsed_showinfo_2 @ 0x1] config in time_base: 1/90000, frame_rate: 25/1\n\
        [Parsed_showinfo_2 @ 0x1] config out time_base: 0/0, frame_rate: 0/0\n\
        [Parsed_showinfo_2 @ 0x1] n:   0 pts: 370512345 pts_time:4116.8 fmt:rgb24 sar:1/1 s:240x136 i:P\n";

    fn probe_of(json: serde_json::Value) -> Result<Video> {
        describe("file:/a.mp4".into(), serde_json::from_value(json).unwrap())
    }

    #[test]
    fn frame_time_is_exact_on_long_videos() {
        let frame = parse_frame(LOG).unwrap();

        assert_eq!((frame.width, frame.height), (240, 136));
        assert_eq!(frame.time, 4_116.803_834);
        assert!(frame.time >= 370_512_345.0 / 90_000.0);
        assert_eq!(parse_frame("Output file is empty"), None);
    }

    #[test]
    fn unusable_videos_are_rejected_and_missing_colors_follow_players() {
        let video = |height: u32, space: &str, primaries: Option<&str>| {
            probe_of(serde_json::json!({
                "streams": [{
                    "height": height,
                    "color_space": space,
                    "color_transfer": "bt709",
                    "color_primaries": primaries,
                }],
                "format": { "duration": "9.5", "start_time": "-0.5" },
            }))
            .unwrap()
        };

        assert_eq!(video(1080, "bt470bg", None).color_matrix, "bt709");
        assert_eq!(video(480, "unknown", Some("bt709")).color_matrix, "bt601");
        assert_eq!(video(480, "bt709", Some("bt709")).color_matrix, "auto");
        assert_eq!(video(480, "bt709", None).shift, 0.5);
        assert!(
            probe_of(serde_json::json!({ "streams": [], "format": { "duration": "9.5" } }))
                .is_err()
        );
        assert!(
            probe_of(serde_json::json!({ "streams": [{ "height": 720 }], "format": {} })).is_err()
        );
    }

    /// Needs the `ffmpeg` and `ffprobe` programs and is skipped without them.
    #[tokio::test]
    async fn real_videos_keep_their_shape_and_drop_repeated_frames() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("-вертикальный 'ролик'.mp4");
        let made = Command::new("ffmpeg")
            .args(["-v", "error", "-f", "lavfi", "-i"])
            .arg("testsrc=size=360x640:rate=25:duration=9")
            .args(["-c:v", "mpeg4", "-g", "50", "-sc_threshold", "1000000000"])
            .arg(&path)
            .status()
            .await;

        if !made.is_ok_and(|status| status.success()) {
            return;
        }

        let sheet = cut(path.clone()).await.unwrap();

        assert_eq!(sheet.times, [0.0, 2.0, 4.0, 6.0, 8.0]);
        assert_eq!((sheet.width, sheet.height), (136, 240));
        assert_eq!(sheet.columns, 5);
        assert!(sheet.picture.starts_with(&[0xff, 0xd8]));

        tokio::fs::write(&path, b"#EXTM3U\n#EXTINF:1,\n/etc/hosts\n")
            .await
            .unwrap();

        assert!(cut(path).await.is_err());
    }
}
