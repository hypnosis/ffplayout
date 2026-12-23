//! Strips of small preview frames. Each video is cut once, on request, and the result is cached outside the
//! media folders.

use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    future::Future,
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, Mutex as StdMutex, PoisonError},
    time::{Duration, Instant, UNIX_EPOCH},
};

use log::*;
use serde::{Deserialize, Serialize};
use tokio::{
    fs,
    sync::{Mutex, Semaphore},
    time::{error::Elapsed, timeout},
};

mod cut;

use crate::utils::errors::ServiceError;

const CACHE_FOLDER: &str = ".frame-strips";
const BUILD_LIMIT: Duration = Duration::from_secs(3 * 60);
const MAX_ATTEMPTS: u32 = 3;
const RETRY_DELAY: Duration = Duration::from_secs(10 * 60);

type Cut = Pin<Box<dyn Future<Output = anyhow::Result<Sheet>> + Send>>;
type Cutter = Box<dyn Fn(PathBuf) -> Cut + Send + Sync>;

/// All frames of one video in a single picture, row by row.
pub(crate) struct Sheet {
    picture: Vec<u8>,
    columns: u32,
    width: u32,
    height: u32,
    /// Exact time of every frame in seconds.
    times: Vec<f64>,
}

/// State of a video file. A replaced file differs in size or modification time.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Source {
    path: PathBuf,
    size: u64,
    modified_nanos: u64,
}

impl Source {
    async fn read(path: &Path) -> Result<Self, ServiceError> {
        let metadata = match fs::metadata(path).await {
            Ok(metadata) if metadata.is_file() => metadata,
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error.into()),
            _ => return Err(ServiceError::NotFound("File not found".to_string())),
        };
        let modified = metadata
            .modified()?
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();

        Ok(Self {
            path: path.to_path_buf(),
            size: metadata.len(),
            modified_nanos: modified.as_nanos() as u64,
        })
    }

    fn version(&self) -> String {
        format!("{:x}-{:x}", self.size, self.modified_nanos)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct StripInfo {
    /// Changes together with the video file.
    version: String,
    columns: u32,
    width: u32,
    height: u32,
    times: Vec<f64>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum StripStatus {
    Ready(StripInfo),
    /// The strip is being built or waits until another one is finished.
    Pending,
    Failed,
}

#[derive(Deserialize, Serialize)]
struct CacheEntry {
    source: Source,
    info: StripInfo,
}

struct Failure {
    source: Source,
    attempts: u32,
    at: Instant,
}

impl Failure {
    fn is_final(&self) -> bool {
        self.attempts >= MAX_ATTEMPTS || self.at.elapsed() < RETRY_DELAY
    }
}

pub struct FrameStrips {
    folder: PathBuf,
    cutter: Cutter,
    /// The whole server builds one strip at a time.
    slot: Arc<Semaphore>,
    failures: StdMutex<HashMap<PathBuf, Failure>>,
    /// Cleaning must not see a half-written entry.
    writing: Mutex<()>,
}

impl FrameStrips {
    /// Keeps the cache in its own folder inside `data_folder`.
    pub fn new(data_folder: &Path) -> Self {
        Self::with_cutter(data_folder, Box::new(|path| Box::pin(cut::cut(path))))
    }

    fn with_cutter(data_folder: &Path, cutter: Cutter) -> Self {
        Self {
            folder: data_folder.join(CACHE_FOLDER),
            cutter,
            slot: Arc::new(Semaphore::new(1)),
            failures: StdMutex::default(),
            writing: Mutex::default(),
        }
    }

    /// Reports the strip of a video and starts building a missing one when nothing else is being built.
    ///
    /// Nothing is queued: whoever still needs the strip asks again, so videos nobody looks at cost nothing.
    /// The caller checks access to `path`.
    pub async fn status(self: &Arc<Self>, path: &Path) -> Result<StripStatus, ServiceError> {
        let source = Source::read(path).await?;

        if let Some(status) = self.known(&source).await {
            return Ok(status);
        }

        let Ok(permit) = self.slot.clone().try_acquire_owned() else {
            return Ok(StripStatus::Pending);
        };

        // The previous build may have finished this video after the first check.
        if let Some(status) = self.known(&source).await {
            return Ok(status);
        }

        let strips = self.clone();

        tokio::spawn(async move {
            strips.build(source).await;
            drop(permit);
        });

        Ok(StripStatus::Pending)
    }

    /// The picture of a ready strip. An outdated `version` is reported as missing.
    pub async fn picture(&self, path: &Path, version: &str) -> Result<Vec<u8>, ServiceError> {
        let source = Source::read(path).await?;
        let missing = || ServiceError::NotFound("Frame strip not found".to_string());

        if source.version() != version || self.load(&source).await.is_none() {
            return Err(missing());
        }

        fs::read(self.picture_path(&source))
            .await
            .map_err(|_| missing())
    }

    /// Deletes strips whose videos were removed, moved or replaced.
    pub async fn clean(&self) {
        let _writing = self.writing.lock().await;

        if let Err(error) = self.remove_outdated().await
            && error.kind() != io::ErrorKind::NotFound
        {
            warn!("Cleaning frame strips failed: {error}");
        }
    }

    async fn known(&self, source: &Source) -> Option<StripStatus> {
        if let Some(info) = self.load(source).await {
            return Some(StripStatus::Ready(info));
        }

        let failures = self.failures.lock().unwrap_or_else(PoisonError::into_inner);
        let failure = failures.get(&source.path)?;

        (failure.source == *source && failure.is_final()).then_some(StripStatus::Failed)
    }

    async fn build(&self, source: Source) {
        let started = Instant::now();
        let result = match timeout(BUILD_LIMIT, (self.cutter)(source.path.clone())).await {
            Ok(Ok(sheet)) => self.save(&source, sheet).await.map_err(Into::into),
            Ok(Err(error)) => Err(error),
            Err(error) => Err(anyhow::Error::new(error).context("time limit reached")),
        };

        match result {
            Ok(()) => debug!(
                "Frame strip for {:?} built in {:.1?}",
                source.path,
                started.elapsed()
            ),
            Err(error) => {
                warn!("Frame strip for {:?} failed: {error:#}", source.path);
                self.remember_failure(source, error.is::<Elapsed>());
            }
        }

        self.clean().await;
    }

    /// A busy disk makes any video too slow, so `timed_out` failures delay the next attempt but do not use one up.
    fn remember_failure(&self, source: Source, timed_out: bool) {
        let mut failures = self.failures.lock().unwrap_or_else(PoisonError::into_inner);
        let attempts = failures
            .get(&source.path)
            .filter(|failure| failure.source == source)
            .map_or(0, |failure| failure.attempts);

        failures.retain(|path, _| path.exists());
        failures.insert(
            source.path.clone(),
            Failure {
                source,
                attempts: attempts + u32::from(!timed_out),
                at: Instant::now(),
            },
        );
    }

    async fn load(&self, source: &Source) -> Option<StripInfo> {
        let data = fs::read(self.entry_path(&source.path)).await.ok()?;
        let entry = serde_json::from_slice::<CacheEntry>(&data).ok()?;

        (entry.source == *source).then_some(entry.info)
    }

    /// The description is written last: without it the picture does not count.
    async fn save(&self, source: &Source, sheet: Sheet) -> io::Result<()> {
        let _writing = self.writing.lock().await;
        let entry = CacheEntry {
            source: source.clone(),
            info: StripInfo {
                version: source.version(),
                columns: sheet.columns,
                width: sheet.width,
                height: sheet.height,
                times: sheet.times,
            },
        };

        fs::create_dir_all(&self.folder).await?;
        write_atomic(&self.picture_path(source), &sheet.picture).await?;
        write_atomic(&self.entry_path(&source.path), &serde_json::to_vec(&entry)?).await
    }

    async fn remove_outdated(&self) -> io::Result<()> {
        let mut entries = fs::read_dir(&self.folder).await?;
        let mut files = Vec::new();
        let mut current = HashSet::new();

        while let Some(file) = entries.next_entry().await? {
            files.push(file.path());
        }

        for path in &files {
            if let Some(source) = read_source(path).await
                && Source::read(&source.path)
                    .await
                    .is_ok_and(|now| now == source)
            {
                current.insert(self.entry_path(&source.path));
                current.insert(self.picture_path(&source));
            }
        }

        for path in files.iter().filter(|path| !current.contains(*path)) {
            fs::remove_file(path).await?;
        }

        Ok(())
    }

    fn entry_path(&self, video: &Path) -> PathBuf {
        self.folder.join(format!("{}.json", key(video)))
    }

    fn picture_path(&self, source: &Source) -> PathBuf {
        self.folder
            .join(format!("{}-{}.jpg", key(&source.path), source.version()))
    }
}

fn key(video: &Path) -> String {
    let mut hasher = DefaultHasher::new();

    video.hash(&mut hasher);

    format!("{:016x}", hasher.finish())
}

async fn read_source(entry: &Path) -> Option<Source> {
    if entry.extension()? != "json" {
        return None;
    }

    let data = fs::read(entry).await.ok()?;

    Some(serde_json::from_slice::<CacheEntry>(&data).ok()?.source)
}

async fn write_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut temporary = OsString::from(path);

    temporary.push(".tmp");
    fs::write(&temporary, data).await?;

    fs::rename(temporary, path).await
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};

    use anyhow::Context;
    use tempfile::TempDir;
    use tokio::sync::Notify;

    use super::*;

    /// Strips with a cutter that waits for `finish`, fails for files containing "broken" and times out for "slow" ones.
    struct Fixture {
        strips: Arc<FrameStrips>,
        finish: Arc<Notify>,
        cuts: Arc<AtomicU32>,
        folder: TempDir,
    }

    impl Fixture {
        fn new() -> Self {
            let folder = tempfile::tempdir().unwrap();
            let finish = Arc::new(Notify::new());
            let cuts = Arc::new(AtomicU32::new(0));
            let (wait, counter) = (finish.clone(), cuts.clone());
            let cutter: Cutter = Box::new(move |path| {
                let wait = wait.clone();

                counter.fetch_add(1, Ordering::SeqCst);

                Box::pin(async move {
                    wait.notified().await;
                    let content = std::fs::read(path)?;

                    anyhow::ensure!(content != b"broken", "broken video");
                    if content == b"slow" {
                        timeout(Duration::ZERO, std::future::pending::<()>())
                            .await
                            .context("time limit reached")?;
                    }

                    Ok(Sheet {
                        picture: content,
                        columns: 1,
                        width: 240,
                        height: 136,
                        times: vec![0.0],
                    })
                })
            });

            Self {
                strips: Arc::new(FrameStrips::with_cutter(folder.path(), cutter)),
                finish,
                cuts,
                folder,
            }
        }

        /// Pretends that the pause between attempts is over.
        fn end_pause(&self, path: &Path) {
            let mut failures = self.strips.failures.lock().unwrap();

            failures.get_mut(path).unwrap().at = Instant::now()
                .checked_sub(RETRY_DELAY)
                .expect("the clock runs long enough");
        }

        fn video(&self, name: &str, content: &str) -> PathBuf {
            let path = self.folder.path().join(name);

            std::fs::write(&path, content).unwrap();

            path
        }

        async fn finish_build(&self) {
            self.finish.notify_one();
            let _permit = self.strips.slot.acquire().await.unwrap();
        }

        async fn status(&self, path: &Path) -> StripStatus {
            self.strips.status(path).await.unwrap()
        }

        async fn ready(&self, path: &Path) -> StripInfo {
            assert_eq!(self.status(path).await, StripStatus::Pending);
            self.finish_build().await;

            match self.status(path).await {
                StripStatus::Ready(info) => info,
                other => panic!("unexpected status {other:?}"),
            }
        }

        fn cached_files(&self) -> usize {
            std::fs::read_dir(&self.strips.folder).unwrap().count()
        }
    }

    #[tokio::test]
    async fn repeated_requests_share_one_build_and_other_videos_wait() {
        let fixture = Fixture::new();
        let first = fixture.video("first.mp4", "first");
        let second = fixture.video("second.mp4", "second");

        assert_eq!(fixture.status(&first).await, StripStatus::Pending);
        assert_eq!(fixture.status(&first).await, StripStatus::Pending);
        assert_eq!(fixture.status(&second).await, StripStatus::Pending);
        fixture.finish_build().await;

        assert!(matches!(
            fixture.status(&first).await,
            StripStatus::Ready(_)
        ));
        assert_eq!(fixture.cuts.load(Ordering::SeqCst), 1);

        fixture.ready(&second).await;

        assert_eq!(fixture.cuts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn replaced_and_removed_videos_lose_their_strips() {
        let fixture = Fixture::new();
        let path = fixture.video("video.mp4", "old");
        let old = fixture.ready(&path).await;

        assert_eq!(
            fixture.strips.picture(&path, &old.version).await.unwrap(),
            b"old"
        );

        fixture.video("video.mp4", "replacement");

        assert!(fixture.strips.picture(&path, &old.version).await.is_err());

        let new = fixture.ready(&path).await;

        assert_ne!(new.version, old.version);
        assert_eq!(
            fixture.strips.picture(&path, &new.version).await.unwrap(),
            b"replacement"
        );
        assert_eq!(fixture.cached_files(), 2);

        std::fs::remove_file(&path).unwrap();
        fixture.strips.clean().await;

        assert_eq!(fixture.cached_files(), 0);
        assert!(matches!(
            fixture.strips.status(&path).await,
            Err(ServiceError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn video_changed_during_the_build_is_not_shown_with_old_frames() {
        let fixture = Fixture::new();
        let path = fixture.video("video.mp4", "old");

        assert_eq!(fixture.status(&path).await, StripStatus::Pending);
        fixture.video("video.mp4", "replacement");
        fixture.finish_build().await;

        assert_eq!(fixture.cached_files(), 0);
        assert_eq!(fixture.status(&path).await, StripStatus::Pending);
    }

    #[tokio::test]
    async fn failures_are_reported_and_retried_a_limited_number_of_times() {
        let fixture = Fixture::new();
        let path = fixture.video("video.mp4", "broken");

        for attempt in 1..=MAX_ATTEMPTS {
            assert_eq!(fixture.status(&path).await, StripStatus::Pending);
            fixture.finish_build().await;

            assert_eq!(fixture.status(&path).await, StripStatus::Failed);
            assert_eq!(fixture.cuts.load(Ordering::SeqCst), attempt);

            fixture.end_pause(&path);
        }

        assert_eq!(fixture.status(&path).await, StripStatus::Failed);
        assert_eq!(fixture.cuts.load(Ordering::SeqCst), MAX_ATTEMPTS);

        fixture.video("video.mp4", "repaired");
        fixture.ready(&path).await;
    }

    #[tokio::test]
    async fn timeouts_never_give_a_video_up() {
        let fixture = Fixture::new();
        let path = fixture.video("video.mp4", "slow");

        for _ in 0..=MAX_ATTEMPTS {
            assert_eq!(fixture.status(&path).await, StripStatus::Pending);
            fixture.finish_build().await;
            assert_eq!(fixture.status(&path).await, StripStatus::Failed);
            fixture.end_pause(&path);
        }

        assert_eq!(fixture.status(&path).await, StripStatus::Pending);
    }
}
