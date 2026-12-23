use std::{
    fmt,
    str::FromStr,
    sync::{PoisonError, atomic::Ordering},
};

use jiff::civil::Date;
use log::*;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::{Pool, Sqlite};

use crate::{
    db::{handles, models::TextPreset},
    player::{
        controller::ChannelManager,
        utils::{
            Media, get_delta, get_media_map, json_serializer::set_defaults, modified_time,
            time_in_seconds,
        },
    },
    utils::{
        config::{PlayoutConfig, ProcessMode},
        errors::ServiceError,
        playlist::{playlist_path, read_playlist},
        text::text_config,
        time_machine::time_now,
    },
};

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct ControlParams {
    pub control: PlayerCtl,
}

#[derive(Debug, Default, Serialize, Deserialize, Clone, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ProcessCtl {
    #[default]
    Status,
    Start,
    Stop,
    Restart,
}

impl FromStr for ProcessCtl {
    type Err = String;

    fn from_str(input: &str) -> Result<Self, Self::Err> {
        match input.to_lowercase().as_str() {
            "status" => Ok(Self::Status),
            "start" => Ok(Self::Start),
            "stop" => Ok(Self::Stop),
            "restart" => Ok(Self::Restart),
            _ => Err(format!("Command '{input}' not found!")),
        }
    }
}

impl fmt::Display for ProcessCtl {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match *self {
            Self::Status => write!(f, "status"),
            Self::Start => write!(f, "start"),
            Self::Stop => write!(f, "stop"),
            Self::Restart => write!(f, "restart"),
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize, Clone, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum PlayerCtl {
    Back,
    Next,
    #[default]
    Reset,
}

impl FromStr for PlayerCtl {
    type Err = String;

    fn from_str(input: &str) -> Result<Self, Self::Err> {
        match input.to_lowercase().as_str() {
            "back" => Ok(Self::Back),
            "next" => Ok(Self::Next),
            "reset" => Ok(Self::Reset),
            _ => Err(format!("Command '{input}' not found!")),
        }
    }
}

impl fmt::Display for PlayerCtl {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match *self {
            Self::Back => write!(f, "back"),
            Self::Next => write!(f, "next"),
            Self::Reset => write!(f, "reset"),
        }
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct Process {
    pub command: ProcessCtl,
}

pub async fn send_message(
    manager: ChannelManager,
    message: TextPreset,
) -> Result<Map<String, Value>, ServiceError> {
    let mut data_map = Map::new();

    let text = (!message.text.trim().is_empty()).then(|| message.text.clone());
    if text.is_none() && !message.use_filename {
        manager.text_overlay.clear();
        data_map.insert("message".to_string(), json!("text overlay cleared"));
        return Ok(data_map);
    }

    manager
        .text_overlay
        .set(Some(text_config(&message, text, message.use_filename)));
    data_map.insert("message".to_string(), json!("text overlay updated"));
    Ok(data_map)
}

/// A filler longer than its file is stored as a run of titled items with the
/// same source, each playing from the start. Navigation treats a run as one clip.
fn repeats_previous(list: &[Media], index: usize) -> bool {
    let Some(previous) = index.checked_sub(1).and_then(|previous| list.get(previous)) else {
        return false;
    };

    list.get(index).is_some_and(|media| {
        !media.source.is_empty()
            && media.source == previous.source
            && media.title.as_ref().is_some_and(|title| !title.is_empty())
            && media.title == previous.title
            && media.seek == 0.0
            && previous.seek == 0.0
    })
}

fn run_start(list: &[Media], mut index: usize) -> usize {
    while repeats_previous(list, index) {
        index -= 1;
    }

    index
}

/// The day's program when its file was edited after the iterator read it. The
/// iterator still reloads it for the next clip and starts the validation then.
async fn edited_program(
    manager: &ChannelManager,
    config: &PlayoutConfig,
    date: &str,
) -> Option<Vec<Media>> {
    let path = playlist_path(config, date).ok()?;
    let modified = modified_time(&path.to_string_lossy()).await?;
    let loaded = manager
        .playlist_modified
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();

    if loaded.as_ref() == Some(&modified) {
        return None;
    }

    // A missing, broken or empty file keeps the loaded list.
    let mut playlist = read_playlist(config, date.to_owned()).await.ok()?;
    playlist.start_sec = config.playlist.start_sec;
    set_defaults(config, &mut playlist);

    (!playlist.program.is_empty()).then_some(playlist.program)
}

/// Seconds of the broadcast day `date` that are on air now.
fn broadcast_position(config: &PlayoutConfig, date: &str, shift: f64) -> f64 {
    let timezone = &config.channel.timezone;
    let days = date
        .parse::<Date>()
        .ok()
        .and_then(|date| date.until(time_now(timezone).date()).ok())
        .map_or(0, |span| span.get_days());

    time_in_seconds(timezone) + f64::from(days) * 86_400.0 + shift
}

/// Finds the item `playing` of the `old` list in the edited one.
fn playing_index(
    old: &[Media],
    playing: usize,
    new: &[Media],
    mut position: f64,
    tolerance: f64,
) -> usize {
    let end = |media: &Media| media.begin.unwrap_or_default() + media.out - media.seek;
    let same = |a: &Media, b: &Media| {
        (&a.source, &a.title, a.seek, a.out) == (&b.source, &b.title, b.seek, b.out)
    };

    // A clip may run slightly early or late, it is still the one on air.
    if let Some(media) = old.get(playing) {
        let begin = media.begin.unwrap_or_default();
        let inside = position.min(end(media) - 0.001).max(begin);

        if (inside - position).abs() <= tolerance {
            position = inside;
        }
    }

    let scheduled = new
        .iter()
        .position(|media| end(media) > position)
        .unwrap_or(new.len());
    let Some(rest) = old.get(playing..).filter(|rest| !rest.is_empty()) else {
        return scheduled;
    };

    if new
        .get(scheduled)
        .is_some_and(|media| same(media, &rest[0]))
    {
        return scheduled;
    }

    // An edit in front of the clip moves it in time, but not what follows it.
    match new.len().checked_sub(rest.len()) {
        Some(moved) if new[moved..].iter().zip(rest).all(|(a, b)| same(a, b)) => moved,
        _ => scheduled,
    }
}

pub async fn control_state(
    conn: &Pool<Sqlite>,
    manager: &ChannelManager,
    command: &PlayerCtl,
) -> Result<Map<String, Value>, ServiceError> {
    // Keep the asynchronous manager lock until navigation is committed: a new
    // engine must not replace this control while playlist/DB updates are pending.
    // The engine's reservation also excludes live activation within this run.
    let playback_control = manager.playback_control.lock().await;
    let navigation = match playback_control.begin_navigation() {
        Ok(navigation) => navigation,
        Err(ff_engine::NavigationBlocked::Live) => {
            return Ok(Map::from_iter([
                ("operation".to_string(), json!("ignored")),
                ("reason".to_string(), json!("live_ingest_active")),
            ]));
        }
        Err(ff_engine::NavigationBlocked::Busy) => {
            return Err(ServiceError::Conflict(
                "A navigation command is already being processed".to_string(),
            ));
        }
    };
    let config = manager.playback_config().await;

    if config.processing.mode == ProcessMode::Folder && config.processing.stream_copy {
        // Folder entries have no scheduled start. Resolve the actual file
        // in the iterator, where probing can skip unusable candidates.
        let (operation, target) = match command {
            PlayerCtl::Back => {
                let count = manager.current_list.lock().await.len();
                let index = manager.current_index.load(Ordering::SeqCst).min(count);
                let previous = index
                    .checked_sub(2)
                    .unwrap_or_else(|| count.saturating_sub(1));

                ("move_to_last", Some(previous))
            }
            PlayerCtl::Next => ("move_to_next", None),
            PlayerCtl::Reset => {
                manager.list_init.store(true, Ordering::SeqCst);

                ("reset_playout_state", None)
            }
        };

        *manager.navigation_target.lock().await = target;
        navigation.commit();

        return Ok(Map::from_iter([("operation".into(), json!(operation))]));
    }

    let id = config.general.channel_id;
    let current_date = manager.current_date.lock().await.clone();
    let infinite = config.playlist.infinit && config.processing.mode == ProcessMode::Playlist;
    // Read the file first: no list lock may be held meanwhile.
    let edited = if config.processing.mode == ProcessMode::Playlist
        && !infinite
        && *command != PlayerCtl::Reset
    {
        edited_program(manager, &config, &current_date).await
    } else {
        None
    };
    let mut current_list = manager.current_list.lock().await.clone();
    let mut index = manager.current_index.load(Ordering::SeqCst);
    let reloaded = edited.is_some();

    if let Some(program) = edited {
        let shift = manager.channel.lock().await.time_shift;
        let position = broadcast_position(&config, &current_date, shift);
        let playing = index.saturating_sub(1);

        index = 1 + playing_index(
            &current_list,
            playing,
            &program,
            position,
            config.general.stop_threshold,
        );
        current_list = program;
    }

    let mut data_map = Map::new();
    let mut shift = 0.0;
    let mut target = None;

    match command {
        PlayerCtl::Back => {
            let previous = if infinite {
                let current = index.saturating_sub(1);
                let rows = current_list.iter().enumerate();

                rows.clone()
                    .take(current)
                    .rev()
                    .chain(rows.skip(current).rev())
                    .find(|(_, media)| !media.skip && media.is_infinite_slot_playable())
            } else {
                index
                    .checked_sub(1)
                    .and_then(|current| run_start(&current_list, current).checked_sub(1))
                    .map(|previous| run_start(&current_list, previous))
                    .and_then(|previous| current_list.get(previous).map(|media| (previous, media)))
            };

            if let Some((previous, media)) = previous {
                (shift, _) = get_delta(&config, &media.begin.unwrap_or(0.0));

                info!(channel = id; "Move to last clip");
                target = Some(previous);

                data_map.insert("operation".to_string(), json!("move_to_last"));
                data_map.insert("shifted_seconds".to_string(), json!(shift));
                data_map.insert("media".to_string(), get_media_map(media.clone()));
            }
        }

        PlayerCtl::Next => {
            let next = if infinite {
                let rows = current_list.iter().enumerate();

                rows.clone()
                    .skip(index)
                    .chain(rows.take(index))
                    .find(|(_, media)| !media.skip && media.is_infinite_slot_playable())
            } else {
                (index..current_list.len())
                    .find(|&next| !repeats_previous(&current_list, next))
                    .map(|next| (next, &current_list[next]))
            };

            if let Some((next, media)) = next {
                (shift, _) = get_delta(&config, &media.begin.unwrap_or(0.0));

                info!(channel = id; "Move to next clip");
                target = Some(next);

                data_map.insert("operation".to_string(), json!("move_to_next"));
                data_map.insert("shifted_seconds".to_string(), json!(shift));
                data_map.insert("media".to_string(), get_media_map(media.clone()));
            }
        }

        PlayerCtl::Reset => {
            info!(channel = id; "Reset playout to original state");

            data_map.insert("operation".to_string(), json!("reset_playout_state"));
        }
    }

    // Only repeats of the running clip are left in this direction. Interrupting
    // it would just start the next repeat.
    let only_repeats = match command {
        PlayerCtl::Back => index >= 2 && index <= current_list.len(),
        PlayerCtl::Next => index < current_list.len(),
        PlayerCtl::Reset => false,
    };

    if target.is_none() && (only_repeats || (infinite && *command != PlayerCtl::Reset)) {
        return Ok(Map::from_iter([
            ("operation".to_string(), json!("ignored")),
            ("reason".to_string(), json!("no_playable_clip")),
        ]));
    }

    handles::update_stat(conn, id, &Some(current_date), shift).await?;
    manager.channel.lock().await.time_shift = shift;
    if infinite {
        *manager.navigation_target.lock().await = target;
    } else if let Some(index) = target {
        let mut list = manager.current_list.lock().await;

        if reloaded {
            *list = current_list;
        }
        manager.current_index.store(index, Ordering::SeqCst);
    }
    if *command == PlayerCtl::Reset {
        manager.list_init.store(true, Ordering::SeqCst);
    }
    navigation.commit();
    drop(playback_control);

    Ok(data_map)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        db::models::Channel,
        player::utils::{Media, get_data_map},
        utils::{
            config::{LiveInput, PlayoutConfig},
            system::SystemStat,
        },
    };

    async fn manager() -> ChannelManager {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE channels (id INTEGER PRIMARY KEY, last_date TEXT, time_shift REAL)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO channels VALUES (1, '2026-09-08', 42.0)")
            .execute(&pool)
            .await
            .unwrap();
        // Any attempted write is a failure, even if values happen to match.
        sqlx::query("CREATE TRIGGER reject_stat_update BEFORE UPDATE ON channels BEGIN SELECT RAISE(ABORT, 'unexpected status write'); END")
            .execute(&pool).await.unwrap();
        let mut config = PlayoutConfig::default();
        config.general.channel_id = 1;
        config.playlist.start_sec = Some(0.0);
        config.channel.storage = std::env::temp_dir();
        let manager = ChannelManager::new(
            pool,
            Channel {
                id: 1,
                time_shift: 42.0,
                ..Channel::default()
            },
            config,
            tokio_util::sync::CancellationToken::new(),
            SystemStat::default(),
        )
        .await
        .unwrap();
        manager.current_index.store(2, Ordering::SeqCst);
        manager.list_init.store(false, Ordering::SeqCst);
        *manager.current_date.lock().await = "2026-09-08".into();
        *manager.current_list.lock().await = vec![Media::default(); 3];
        manager
    }

    /// One day: clip, filler repeated three times, clip, a single filler, two
    /// repeats of another file. Every item is ten seconds long.
    fn day() -> Vec<Media> {
        [
            ("a.mp4", None),
            ("crane.mp4", Some("Filler")),
            ("crane.mp4", Some("Filler")),
            ("crane.mp4", Some("Filler")),
            ("b.mp4", None),
            ("crane.mp4", Some("Filler")),
            ("card.jpg", Some("Filler")),
            ("card.jpg", Some("Filler")),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, (source, title))| Media {
            index: Some(index),
            begin: Some(index as f64 * 10.0),
            source: source.into(),
            title: title.map(Into::into),
            out: 10.0,
            duration: 10.0,
            ..Media::default()
        })
        .collect()
    }

    /// Navigates while the item `playing` is on air and returns the target.
    async fn navigate(list: Vec<Media>, playing: usize, command: PlayerCtl) -> Option<usize> {
        let manager = manager().await;
        sqlx::query("DROP TRIGGER reject_stat_update")
            .execute(&manager.db_pool)
            .await
            .unwrap();
        *manager.current_list.lock().await = list.clone();
        manager.current_index.store(playing + 1, Ordering::SeqCst);

        let response = control_state(&manager.db_pool, &manager, &command)
            .await
            .unwrap();
        let index = manager.current_index.load(Ordering::SeqCst);
        let shift = manager.channel.lock().await.time_shift;

        if response["operation"] == "ignored" {
            assert_eq!(response["reason"], "no_playable_clip");
            assert_eq!((index, shift), (playing + 1, 42.0), "nothing may change");
            return None;
        }

        // The shift must lead to the same item as the index: the iterator uses
        // the shift when it has to reload the playlist.
        let config = manager.config.read().await.clone();
        let (expected, _) = get_delta(&config, &list[index].begin.unwrap());
        assert!((shift - expected).abs() < 1.0, "{shift} != {expected}");

        Some(index)
    }

    #[tokio::test]
    async fn navigation_treats_repeats_as_one_clip() {
        use PlayerCtl::{Back, Next};

        for (playing, command, expected) in [
            // Into the run, always to its beginning.
            (0, Next, Some(1)),
            (4, Back, Some(1)),
            // Out of the run from any repeat.
            (1, Next, Some(4)),
            (2, Next, Some(4)),
            (3, Next, Some(4)),
            (1, Back, Some(0)),
            (3, Back, Some(0)),
            // A run of one, next to a run of another file with the same title.
            (4, Next, Some(5)),
            (5, Next, Some(6)),
            (5, Back, Some(4)),
            (7, Back, Some(5)),
            // The run at the end of the day has nothing after it.
            (6, Next, None),
        ] {
            assert_eq!(
                navigate(day(), playing, command.clone()).await,
                expected,
                "{command} from {playing}"
            );
        }
        // The run at the beginning of the day has nothing before it.
        assert_eq!(navigate(day().split_off(1), 2, Back).await, None);
    }

    #[tokio::test]
    async fn only_titled_full_repeats_are_one_clip() {
        let untitled = || {
            let mut list = day();
            list.iter_mut().for_each(|media| media.title = None);
            list
        };
        let empty_title = || {
            let mut list = day();
            list.iter_mut()
                .for_each(|media| media.title = Some(String::new()));
            list
        };
        let continued = || {
            let mut list = day();
            list[2].seek = 5.0;
            list
        };
        let gaps = || {
            let mut list = day();
            list.iter_mut().for_each(|media| media.source.clear());
            list
        };

        for list in [untitled(), empty_title(), continued(), gaps()] {
            assert_eq!(navigate(list.clone(), 1, PlayerCtl::Next).await, Some(2));
            assert_eq!(navigate(list, 3, PlayerCtl::Back).await, Some(2));
        }
    }

    const CRANE: (&str, u32) = ("crane", 60);

    /// A day file: named items follow each other, an empty name is a gap.
    fn save_day(manager: &ChannelManager, date: &str, items: &[(&str, u32)]) {
        let picture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests_assets/storage/media_mix/still.jpg");
        let program: Vec<_> = items
            .iter()
            .map(|(name, seconds)| {
                let source = if name.is_empty() {
                    String::new()
                } else {
                    picture.to_string_lossy().into_owned()
                };
                json!({"source": source, "title": name, "in": 0, "out": seconds, "duration": seconds})
            })
            .collect();
        write_day(
            manager,
            date,
            &json!({"date": date, "program": program}).to_string(),
        );
    }

    fn day_path(manager: &ChannelManager, date: &str) -> std::path::PathBuf {
        let config = manager.config.try_read().unwrap();

        crate::utils::playlist::playlist_path(&config, date).unwrap()
    }

    fn write_day(manager: &ChannelManager, date: &str, contents: &str) {
        let path = day_path(manager, date);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }

    /// A channel that plays the saved day through the real iterator.
    struct OnAir {
        runtime: tokio::runtime::Runtime,
        manager: ChannelManager,
        pool: Pool<Sqlite>,
        program: crate::player::input::CurrentProgram,
    }

    const DATE: &str = "2026-12-20";

    impl OnAir {
        fn start(items: &[(&str, u32)], start_sec: f64, shift: f64, clock: &str) -> Self {
            use crate::{
                player::input::CurrentProgram, test_support::channel_manager,
                utils::time_machine::with_mock_time,
            };

            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let (manager, pool) = runtime.block_on(channel_manager());
            runtime.block_on(async {
                let mut config = manager.config.write().await;
                config.channel.timezone = Some(jiff::tz::TimeZone::UTC);
                config.general.skip_validation = true;
                config.general.stop_threshold = 11.0;
                config.playlist.start_sec = Some(start_sec);
                config.playlist.length = "24:00:00".into();
                config.playlist.length_sec = Some(86_400.0);
                config.playlist.infinit = false;
                drop(config);
                let mut channel = manager.channel.lock().await;
                channel.last_date = Some(DATE.into());
                channel.time_shift = shift;
            });
            save_day(&manager, DATE, items);

            let program = with_mock_time(clock, || {
                runtime.block_on(async {
                    let mut program = CurrentProgram::new(manager.clone()).await;
                    program.next().await.unwrap();
                    program
                })
            });

            Self {
                runtime,
                manager,
                pool,
                program,
            }
        }

        fn playing(&self) -> usize {
            self.manager.current_index.load(Ordering::SeqCst) - 1
        }

        /// Sends the command only: the target index.
        fn command(&self, command: &PlayerCtl, clock: &str) -> usize {
            crate::utils::time_machine::with_mock_time(clock, || {
                self.runtime
                    .block_on(control_state(&self.pool, &self.manager, command))
                    .unwrap()
            });

            self.manager.current_index.load(Ordering::SeqCst)
        }

        /// Sends the command and lets the iterator pick the clip: its title
        /// and index. It has to play from the beginning.
        fn navigate(&mut self, command: &PlayerCtl, clock: &str) -> (String, usize) {
            let (manager, pool, program) = (&self.manager, &self.pool, &mut self.program);
            let node = crate::utils::time_machine::with_mock_time(clock, || {
                self.runtime.block_on(async {
                    control_state(pool, manager, command).await.unwrap();
                    let target = manager.current_index.load(Ordering::SeqCst);
                    let shift = manager.channel.lock().await.time_shift;
                    let node = program.next().await.unwrap();

                    assert!(node.graphics_elapsed < 2.0, "not from the beginning");
                    assert_eq!(node.index, Some(target));
                    assert_eq!(manager.current_index.load(Ordering::SeqCst), target + 1);
                    assert_eq!(manager.channel.lock().await.time_shift, shift);

                    node
                })
            });

            (node.title.unwrap_or_default(), node.index.unwrap())
        }
    }

    impl Drop for OnAir {
        fn drop(&mut self) {
            let storage = self
                .manager
                .config
                .try_read()
                .unwrap()
                .channel
                .storage
                .clone();
            let _ = std::fs::remove_dir_all(storage);
        }
    }

    #[test]
    fn next_after_moving_a_clip_starts_at_its_beginning() {
        let before = [CRANE, CRANE, CRANE, ("b", 60), ("c", 60)];
        let after = [CRANE, CRANE, CRANE, CRANE, CRANE, ("b", 60), ("c", 60)];
        let mut air = OnAir::start(&before, 0.0, 0.0, "2026-12-20T00:01:10Z");

        assert_eq!(air.playing(), 1);
        save_day(&air.manager, DATE, &after);
        assert_eq!(
            air.navigate(&PlayerCtl::Next, "2026-12-20T00:01:15Z"),
            ("b".into(), 5)
        );
        // The iterator has read and published the new file itself, so its
        // validation has started and the next jump is a plain one.
        let path = day_path(&air.manager, DATE);
        let modified = air.runtime.block_on(modified_time(&path.to_string_lossy()));
        assert_eq!(*air.manager.playlist_modified.lock().unwrap(), modified);
        assert_eq!(
            air.navigate(&PlayerCtl::Next, "2026-12-20T00:01:20Z"),
            ("c".into(), 6)
        );
    }

    #[test]
    fn back_after_an_edit_starts_at_the_beginning() {
        let before = [("a", 60), CRANE, CRANE, ("b", 60), ("c", 60)];
        let after = [("a", 60), ("x", 60), CRANE, ("b", 60), ("c", 60)];
        let mut air = OnAir::start(&before, 0.0, 0.0, "2026-12-20T00:03:10Z");

        assert_eq!(air.playing(), 3);
        save_day(&air.manager, DATE, &after);
        assert_eq!(
            air.navigate(&PlayerCtl::Back, "2026-12-20T00:03:20Z"),
            ("crane".into(), 2)
        );
    }

    #[test]
    fn navigation_follows_the_playing_clip_through_an_edit() {
        use PlayerCtl::{Back, Next};

        let abc = &[("a", 60), ("b", 60), ("c", 60)][..];
        let axbc = &[("a", 60), ("x", 60), ("b", 60), ("c", 60)][..];
        let abxc = &[("a", 60), ("b", 60), ("x", 60), ("c", 60)][..];
        let cranes = &[("a", 60), CRANE, CRANE, CRANE, ("c", 60)][..];
        let fewer = &[("a", 60), CRANE, CRANE, ("c", 60)][..];

        for (name, before, after, start, press, command, expected) in [
            (
                "inserted before",
                abc,
                axbc,
                "01:10",
                "01:15",
                Next,
                ("c", 3),
            ),
            (
                "inserted before",
                abc,
                axbc,
                "01:10",
                "01:15",
                Back,
                ("x", 1),
            ),
            (
                "removed before",
                axbc,
                abc,
                "02:10",
                "02:15",
                Next,
                ("c", 2),
            ),
            (
                "removed before",
                axbc,
                abc,
                "02:10",
                "02:15",
                Back,
                ("a", 0),
            ),
            // The clip runs a little past its slot.
            ("late", abc, abxc, "01:10", "02:03", Next, ("x", 2)),
            ("repeats", cranes, fewer, "02:10", "02:15", Next, ("c", 3)),
            ("repeats", cranes, fewer, "02:10", "02:15", Back, ("a", 0)),
            // The clip itself is gone: go on from what is scheduled now.
            (
                "removed, gap left",
                abc,
                &[("a", 60), ("", 60), ("c", 60)],
                "01:10",
                "01:15",
                Next,
                ("c", 2),
            ),
            (
                "removed, rest moved up",
                axbc,
                &[("a", 60), ("b", 60), ("c", 60)],
                "01:10",
                "01:15",
                Next,
                ("c", 2),
            ),
        ] {
            let mut air = OnAir::start(before, 0.0, 0.0, &format!("2026-12-20T00:{start}Z"));

            save_day(&air.manager, DATE, after);
            assert_eq!(
                air.navigate(&command, &format!("2026-12-20T00:{press}Z")),
                (expected.0.into(), expected.1),
                "{name}, {command}"
            );
        }
    }

    #[test]
    fn navigation_after_an_edit_keeps_the_shift_and_the_broadcast_day() {
        // Shifted by ten minutes: 00:00:10 on the clock is 00:10:10 of the day.
        let before = [("a", 600), CRANE, CRANE, ("b", 60), ("c", 60)];
        let after = [("a", 600), CRANE, CRANE, CRANE, ("b", 60), ("c", 60)];
        let mut air = OnAir::start(&before, 0.0, 600.0, "2026-12-20T00:00:10Z");

        assert_eq!(air.playing(), 1);
        save_day(&air.manager, DATE, &after);
        assert_eq!(
            air.navigate(&PlayerCtl::Next, "2026-12-20T00:00:15Z"),
            ("b".into(), 4)
        );

        // The day starts at 06:00, so 02:05 still belongs to the day before.
        let before = [("a", 72_000), ("crane", 1800), ("b", 600), ("c", 600)];
        let after = [
            ("a", 72_000),
            ("crane", 1800),
            ("crane", 1800),
            ("b", 600),
            ("c", 600),
        ];
        let mut air = OnAir::start(&before, 21_600.0, 0.0, "2026-12-21T02:05:00Z");

        assert_eq!(air.playing(), 1);
        save_day(&air.manager, "2026-12-21", &[("tomorrow", 86_400)]);
        save_day(&air.manager, DATE, &after);
        assert_eq!(
            air.navigate(&PlayerCtl::Next, "2026-12-21T02:06:00Z"),
            ("b".into(), 3)
        );
    }

    #[test]
    fn unreadable_or_unchanged_file_keeps_the_loaded_list() {
        let day = [("a", 60), ("b", 60), ("c", 60)];
        let start = || OnAir::start(&day, 0.0, 0.0, "2026-12-20T00:01:10Z");
        let press = "2026-12-20T00:01:15Z";

        for contents in ["{broken", r#"{"date":"2026-12-20","program":[]}"#] {
            let air = start();
            write_day(&air.manager, DATE, contents);
            assert_eq!(air.command(&PlayerCtl::Next, press), 2, "{contents}");
            assert_eq!(air.manager.current_list.try_lock().unwrap().len(), 3);
        }

        let mut air = start();
        std::fs::remove_file(day_path(&air.manager, DATE)).unwrap();
        assert_eq!(air.navigate(&PlayerCtl::Next, press), ("c".into(), 2));

        // An unchanged file is not read again.
        let mut air = start();
        air.manager.current_list.try_lock().unwrap()[2].title = Some("loaded".into());
        assert_eq!(air.navigate(&PlayerCtl::Next, press), ("loaded".into(), 2));
    }

    #[tokio::test]
    async fn pending_mode_changes_do_not_switch_navigation_or_graphics() {
        for active_copy in [false, true] {
            let manager = manager().await;
            let mut active = manager.config.read().await.clone();
            active.processing.mode = ProcessMode::Folder;
            active.processing.stream_copy = active_copy;
            let _guard = manager.track_running_config(active);

            {
                let mut saved = manager.config.write().await;
                saved.processing.mode = ProcessMode::Folder;
                saved.processing.stream_copy = !active_copy;
                saved.processing.graphics_cache_mib = 123;
            }

            let config = manager.playback_config().await;

            assert_eq!(config.processing.stream_copy, active_copy);
            assert_eq!(config.processing.graphics_cache_mib, 123);
            assert_eq!(manager.stream_copy_active().await, active_copy);

            sqlx::query("DROP TRIGGER reject_stat_update")
                .execute(&manager.db_pool)
                .await
                .unwrap();
            control_state(&manager.db_pool, &manager, &PlayerCtl::Back)
                .await
                .unwrap();

            assert_eq!(
                *manager.navigation_target.lock().await,
                active_copy.then_some(0)
            );
            assert_eq!(
                manager.current_index.load(Ordering::SeqCst),
                if active_copy { 2 } else { 0 }
            );
        }
    }

    #[tokio::test]
    async fn engine_control_replacement_waits_for_navigation_commit() {
        use std::{
            future::{Future, poll_fn},
            task::Poll,
        };
        let manager = manager().await;
        sqlx::query("DROP TRIGGER reject_stat_update")
            .execute(&manager.db_pool)
            .await
            .unwrap();
        // Pause navigation after it has reserved the current control but before
        // reading configuration or writing any state.
        let config = manager.config.write().await;
        let mut navigation = Box::pin(control_state(&manager.db_pool, &manager, &PlayerCtl::Reset));
        poll_fn(|cx| {
            assert!(navigation.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        let mut replacement = Box::pin(manager.playback_control.lock());
        poll_fn(|cx| {
            assert!(
                replacement.as_mut().poll(cx).is_pending(),
                "new engine must wait for navigation"
            );
            Poll::Ready(())
        })
        .await;
        drop(config);
        assert_eq!(
            navigation.await.unwrap()["operation"],
            "reset_playout_state"
        );
        let mut current = replacement.await;
        assert_eq!(manager.channel.lock().await.time_shift, 0.0);
        *current = ff_engine::PlaybackControl::default();
        let live = current.try_activate_live().unwrap();
        drop(current);
        let response = control_state(&manager.db_pool, &manager, &PlayerCtl::Back)
            .await
            .unwrap();
        assert_eq!(response["reason"], "live_ingest_active");
        drop(live);
    }

    #[tokio::test]
    async fn cancelled_navigation_releases_engine_replacement_lock() {
        use std::{
            future::{Future, poll_fn},
            task::Poll,
        };
        let manager = manager().await;
        let config = manager.config.write().await;
        let mut navigation = Box::pin(control_state(&manager.db_pool, &manager, &PlayerCtl::Reset));
        poll_fn(|cx| {
            assert!(navigation.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        drop(navigation);
        drop(config);
        let current = manager.playback_control.try_lock().unwrap();
        assert!(current.try_activate_live().is_some());
        assert_eq!(manager.channel.lock().await.time_shift, 42.0);
    }

    #[tokio::test]
    async fn live_navigation_is_ignored_without_memory_or_database_changes() {
        let manager = manager().await;
        let mut running = manager.config.read().await.clone();
        running.ingest.listeners.push(LiveInput {
            id: 17,
            enabled: true,
            name: "On air".to_string(),
            backend: "rtmp".to_string(),
            ..LiveInput::default()
        });
        let _running_config = manager.track_running_config(running);
        let control = manager.playback_control.lock().await.clone();
        let live = control.try_activate_live_for_listener(17).unwrap();
        for command in [PlayerCtl::Back, PlayerCtl::Next, PlayerCtl::Reset] {
            let response = control_state(&manager.db_pool, &manager, &command)
                .await
                .unwrap();
            assert_eq!(response["operation"], "ignored");
            assert_eq!(response["reason"], "live_ingest_active");
            assert_eq!(manager.current_index.load(Ordering::SeqCst), 2);
            assert!(!manager.list_init.load(Ordering::SeqCst));
            assert_eq!(manager.channel.lock().await.time_shift, 42.0);
        }
        assert_eq!(get_data_map(&manager).await["ingest"], true);
        assert_eq!(get_data_map(&manager).await["ingest_listener_id"], 17);
        assert_eq!(
            get_data_map(&manager).await["ingest_listener_name"],
            "On air"
        );
        assert_eq!(
            get_data_map(&manager).await["ingest_listener_backend"],
            "rtmp"
        );

        let mut saved = manager.config.read().await.clone();
        saved.ingest.listeners.push(LiveInput {
            id: 17,
            enabled: true,
            name: "Next listener".to_string(),
            backend: "srt".to_string(),
            ..LiveInput::default()
        });
        manager.update_config(saved).await.unwrap();
        assert_eq!(
            get_data_map(&manager).await["ingest_listener_name"],
            "Next listener"
        );
        assert_eq!(
            get_data_map(&manager).await["ingest_listener_backend"],
            "srt"
        );

        drop(live);
        assert_eq!(get_data_map(&manager).await["ingest"], false);
        assert!(get_data_map(&manager).await["ingest_listener_id"].is_null());
        assert!(
            control.try_activate_live().is_some(),
            "ignored commands must not queue navigation"
        );
    }

    #[tokio::test]
    async fn running_config_guard_does_not_clear_a_newer_playout() {
        let manager = manager().await;
        let first = manager.track_running_config(PlayoutConfig::default());
        let mut newer_config = PlayoutConfig::default();
        newer_config.ingest.listeners.push(LiveInput {
            id: 23,
            name: "New listener".to_string(),
            ..LiveInput::default()
        });
        let second = manager.track_running_config(newer_config);

        drop(first);
        assert_eq!(
            manager.running_listener_label(23).unwrap().0,
            "New listener"
        );

        drop(second);
        assert!(manager.running_config().is_none());
    }

    #[tokio::test]
    async fn failed_navigation_write_preserves_memory_and_releases_reservation() {
        let manager = manager().await;
        let control = manager.playback_control.lock().await.clone();
        for command in [PlayerCtl::Back, PlayerCtl::Next, PlayerCtl::Reset] {
            assert!(
                control_state(&manager.db_pool, &manager, &command)
                    .await
                    .is_err()
            );
            assert_eq!(manager.current_index.load(Ordering::SeqCst), 2);
            assert!(!manager.list_init.load(Ordering::SeqCst));
            assert_eq!(manager.channel.lock().await.time_shift, 42.0);
            assert!(control.try_activate_live().is_some());
        }
    }

    #[tokio::test]
    async fn infinite_navigation_without_playable_clips_leaves_playout_running() {
        let manager = manager().await;
        manager.config.write().await.playlist.infinit = true;

        for command in [PlayerCtl::Back, PlayerCtl::Next] {
            let response = control_state(&manager.db_pool, &manager, &command)
                .await
                .unwrap();

            assert_eq!(response["operation"], "ignored");
            assert_eq!(response["reason"], "no_playable_clip");
            assert!(!manager.playback_control.lock().await.take_navigation());
        }
    }

    #[tokio::test]
    async fn navigation_without_live_still_persists_and_requests_a_clip_change() {
        let manager = manager().await;
        sqlx::query("DROP TRIGGER reject_stat_update")
            .execute(&manager.db_pool)
            .await
            .unwrap();
        let response = control_state(&manager.db_pool, &manager, &PlayerCtl::Reset)
            .await
            .unwrap();
        assert_eq!(response["operation"], "reset_playout_state");
        assert!(manager.list_init.load(Ordering::SeqCst));
        assert_eq!(manager.channel.lock().await.time_shift, 0.0);
        let shift: f64 = sqlx::query_scalar("SELECT time_shift FROM channels WHERE id = 1")
            .fetch_one(&manager.db_pool)
            .await
            .unwrap();
        assert_eq!(shift, 0.0);
        assert!(
            manager
                .playback_control
                .lock()
                .await
                .try_activate_live()
                .is_none(),
            "pending navigation must precede a live takeover"
        );
    }
}
