use std::{
    collections::{HashMap, VecDeque},
    ops::Range,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use log::{error, info, warn};
use serde::{Deserialize, Serialize};
use tokio::{
    fs,
    io::{AsyncSeekExt, AsyncWriteExt, SeekFrom},
    sync::Mutex,
};

use crate::utils::{errors::ServiceError, system::free_space};

const ALLOWED_MIME_TYPES: &[&str] = &[
    "audio/aac",
    "audio/flac",
    "audio/mp4",
    "audio/mpeg",
    "audio/ogg",
    "audio/wav",
    "audio/webm",
    "image/avif",
    "image/gif",
    "image/heic",
    "image/heif",
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/svg+xml",
    "image/webp",
    "text/csv",
    "text/plain",
    "text/xml",
    "video/mp4",
    "video/ogg",
    "video/quicktime",
    // The type `mime_guess` gives to `ts` files.
    "video/vnd.dlna.mpeg-tts",
    "video/webm",
    "video/x-matroska",
];

const GIB: u64 = 1024 * 1024 * 1024;
/// The frontend repeats this limit in `frontend/src/composables/uploadRetry.ts`.
pub(crate) const MAX_UPLOAD_SIZE: u64 = 12 * GIB;
/// Space that must stay free after an upload, so that playout, database and logs keep working.
const MIN_FREE_SPACE_AFTER_UPLOAD: u64 = 10 * GIB;
pub(crate) const MAX_CHUNK_SIZE: u64 = 10 * 1024 * 1024;
pub(crate) const MAX_UPLOAD_REQUEST_SIZE: usize = MAX_CHUNK_SIZE as usize + 64 * 1024;
/// An abandoned upload stops reserving disk space after this pause.
const SPACE_RESERVATION_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const ACTIVE_UPLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const UPLOAD_PRUNE_INTERVAL: Duration = Duration::from_secs(60);
const MAX_BATCH_ID_LENGTH: usize = 128;
/// Chunks sent before a cancellation can still arrive during this time.
const CANCELLED_UPLOAD_MEMORY: Duration = Duration::from_secs(10 * 60);
const MAX_CANCELLED_UPLOADS: usize = 1024;

#[derive(Debug, Deserialize)]
pub struct UploadStatusQuery {
    #[serde(default)]
    pub path: PathBuf,
    pub file_name: String,
    pub size: u64,
    pub batch_id: String,
}

#[derive(Debug, Serialize)]
pub struct UploadStatus {
    pub received_ranges: Vec<(u64, u64)>,
}

#[derive(Debug, Serialize, Deserialize)]
struct PersistedUpload {
    user_id: i32,
    /// Missing in files written by older versions.
    #[serde(default)]
    batch_id: Option<String>,
    total_size: u64,
    ranges: Vec<(u64, u64)>,
}

#[derive(Debug)]
struct UploadState {
    batch_id: String,
    user_id: i32,
    total_size: u64,
    ranges: Vec<Range<u64>>,
    finalizing: bool,
    cancelled: bool,
    last_activity: Instant,
}

impl UploadState {
    /// Bytes this upload is still going to write.
    fn reserved_space(&self, now: Instant) -> u64 {
        if now.saturating_duration_since(self.last_activity) >= SPACE_RESERVATION_TIMEOUT {
            return 0;
        }

        let received: u64 = self
            .ranges
            .iter()
            .map(|range| range.end - range.start)
            .sum();

        self.total_size.saturating_sub(received)
    }
}

#[derive(Clone, Debug)]
pub(super) struct Upload {
    state: Arc<Mutex<UploadState>>,
    pub temp_file: PathBuf,
    metadata_file: PathBuf,
}

#[derive(Debug)]
struct CancelledUpload {
    output_file: PathBuf,
    user_id: i32,
    batch_id: String,
    cancelled_at: Instant,
}

type UploadMap = HashMap<PathBuf, Upload>;

static UPLOADS: LazyLock<Mutex<UploadMap>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static UPLOAD_CREATION: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
/// Oldest first.
static CANCELLED_UPLOADS: LazyLock<Mutex<VecDeque<CancelledUpload>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));
static LAST_UPLOAD_PRUNE: LazyLock<Mutex<Instant>> = LazyLock::new(|| Mutex::new(Instant::now()));

pub(super) fn sanitize_upload_filename(filename: &str) -> Result<String, ServiceError> {
    let sanitized = sanitize_filename::sanitize(filename);
    if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
        return Err(ServiceError::BadRequest("Invalid filename".to_string()));
    }

    validate_mime_type(&sanitized)?;
    Ok(sanitized)
}

fn validate_mime_type(filename: &str) -> Result<(), ServiceError> {
    let mime_type = mime_guess::from_path(filename)
        .first_or_octet_stream()
        .to_string();

    if ALLOWED_MIME_TYPES.contains(&mime_type.as_str()) {
        Ok(())
    } else {
        Err(ServiceError::BadRequest(format!(
            "File type '{mime_type}' is not allowed."
        )))
    }
}

pub(super) fn validate_upload_metadata(
    total_size: u64,
    batch_id: &str,
) -> Result<(), ServiceError> {
    if total_size == 0 {
        return Err(ServiceError::BadRequest(
            "Empty files cannot be uploaded".to_string(),
        ));
    }
    if total_size > MAX_UPLOAD_SIZE {
        return Err(ServiceError::BadRequest(format!(
            "File size exceeds maximum allowed size of {MAX_UPLOAD_SIZE} bytes"
        )));
    }
    if batch_id.trim().is_empty() || batch_id.len() > MAX_BATCH_ID_LENGTH {
        return Err(ServiceError::BadRequest("Invalid batch id".to_string()));
    }

    Ok(())
}

pub(super) fn validate_chunk(
    start: u64,
    end: u64,
    total_size: u64,
    chunk_size: usize,
) -> Result<(), ServiceError> {
    if chunk_size as u64 > MAX_CHUNK_SIZE {
        return Err(ServiceError::BadRequest(format!(
            "Chunk size exceeds maximum allowed chunk size of {MAX_CHUNK_SIZE} bytes"
        )));
    }
    if end <= start || chunk_size as u64 != end - start || end > total_size {
        return Err(ServiceError::BadRequest("Invalid chunk range".to_string()));
    }

    Ok(())
}

fn ensure_space_for_upload(free: u64, missing: u64) -> Result<(), ServiceError> {
    if free.saturating_sub(missing) >= MIN_FREE_SPACE_AFTER_UPLOAD {
        return Ok(());
    }

    Err(ServiceError::InsufficientStorage(format!(
        "Not enough disk space: {:.1} GB free, unfinished uploads need {:.1} GB and {} GB must stay free",
        free as f64 / GIB as f64,
        missing as f64 / GIB as f64,
        MIN_FREE_SPACE_AFTER_UPLOAD / GIB
    )))
}

/// Counts all channels together, even if they use different volumes.
async fn reserved_space() -> u64 {
    let uploads = UPLOADS.lock().await.values().cloned().collect::<Vec<_>>();
    let now = Instant::now();
    let mut reserved = 0;

    for upload in uploads {
        reserved += upload.state.lock().await.reserved_space(now);
    }

    reserved
}

/// Rejects an upload that would fill the disk together with the other running uploads.
/// Runs before an upload starts or resumes.
pub(super) async fn check_free_space(
    upload: &Upload,
    output_file: &Path,
) -> Result<(), ServiceError> {
    let missing = reserved_space().await;
    let directory = output_file.parent().unwrap_or(output_file).to_path_buf();
    let Ok(Some(free)) = tokio::task::spawn_blocking(move || free_space(&directory)).await else {
        warn!("Free disk space is unknown, upload is not checked: {output_file:?}");
        return Ok(());
    };

    let result = ensure_space_for_upload(free, missing);
    if result.is_err() {
        // A refused upload must not keep space reserved for itself.
        let is_empty = upload.state.lock().await.ranges.is_empty();
        if is_empty {
            remove_tracked_upload(output_file, upload).await;
        }
    }

    result
}

fn merge_ranges(ranges: &mut Vec<Range<u64>>) {
    if ranges.is_empty() {
        return;
    }

    ranges.sort_by_key(|range| range.start);
    let mut merged = Vec::with_capacity(ranges.len());
    merged.push(ranges[0].clone());

    for range in ranges.iter().skip(1) {
        let last = merged.last_mut().expect("merged ranges cannot be empty");
        if last.end >= range.start {
            last.end = last.end.max(range.end);
        } else {
            merged.push(range.clone());
        }
    }

    *ranges = merged;
}

fn is_upload_complete(ranges: &[Range<u64>], total_size: u64) -> bool {
    if ranges.is_empty() {
        return false;
    }

    let mut position = 0;
    for range in ranges {
        if range.start != position {
            return false;
        }
        position = range.end;
    }

    position == total_size
}

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut value = path.as_os_str().to_os_string();
    value.push(suffix);
    PathBuf::from(value)
}

fn uploading_path(output_file: &Path) -> PathBuf {
    append_suffix(output_file, ".uploading")
}

fn metadata_path(temp_file: &Path) -> PathBuf {
    append_suffix(temp_file, ".json")
}

async fn persist_upload(upload: &Upload, state: &UploadState) -> Result<(), ServiceError> {
    let persisted = PersistedUpload {
        user_id: state.user_id,
        batch_id: Some(state.batch_id.clone()),
        total_size: state.total_size,
        ranges: state
            .ranges
            .iter()
            .map(|range| (range.start, range.end))
            .collect(),
    };
    let data = serde_json::to_vec(&persisted)?;
    let temporary_metadata = append_suffix(&upload.metadata_file, ".tmp");

    fs::write(&temporary_metadata, data).await?;
    fs::rename(&temporary_metadata, &upload.metadata_file).await?;

    Ok(())
}

async fn active_upload(
    output_file: &Path,
    batch_id: &str,
    user_id: i32,
    total_size: u64,
) -> Result<Option<Upload>, ServiceError> {
    let upload = UPLOADS.lock().await.get(output_file).cloned();
    let Some(upload) = upload else {
        return Ok(None);
    };

    let mut state = upload.state.lock().await;
    if state.cancelled {
        return Ok(None);
    }
    if state.user_id != user_id || state.total_size != total_size {
        return Err(ServiceError::Conflict(
            "Upload metadata does not match the existing upload".to_string(),
        ));
    }
    if state.batch_id != batch_id {
        // A late chunk of a cancelled upload must not take over the one that follows it.
        if is_cancelled(output_file, batch_id, user_id).await {
            return Err(cancelled_error());
        }
        if state.ranges.is_empty() && !state.finalizing {
            state.batch_id = batch_id.to_string();
        } else {
            return Err(ServiceError::Conflict(
                "Another upload is already writing this file".to_string(),
            ));
        }
    }
    state.last_activity = Instant::now();
    drop(state);

    Ok(Some(upload))
}

async fn prune_inactive_uploads() {
    let now = Instant::now();
    {
        let mut last_prune = LAST_UPLOAD_PRUNE.lock().await;
        if now.saturating_duration_since(*last_prune) < UPLOAD_PRUNE_INTERVAL {
            return;
        }
        *last_prune = now;
    }

    let uploads = UPLOADS
        .lock()
        .await
        .iter()
        .map(|(path, upload)| (path.clone(), upload.clone()))
        .collect::<Vec<_>>();
    for (path, upload) in uploads {
        let is_inactive = {
            let state = upload.state.lock().await;
            !state.finalizing
                && now.saturating_duration_since(state.last_activity) >= ACTIVE_UPLOAD_IDLE_TIMEOUT
        };

        if is_inactive {
            remove_tracked_upload(&path, &upload).await;
        }
    }
}

fn restored_state(
    persisted: PersistedUpload,
    batch_id: &str,
    user_id: i32,
    total_size: u64,
) -> Result<UploadState, ServiceError> {
    if persisted.user_id != user_id || persisted.total_size != total_size {
        return Err(ServiceError::Conflict(
            "An incompatible incomplete upload already exists".to_string(),
        ));
    }

    let mut ranges = persisted
        .ranges
        .into_iter()
        .map(|(start, end)| start..end)
        .collect::<Vec<_>>();
    if ranges
        .iter()
        .any(|range| range.start >= range.end || range.end > total_size)
    {
        return Err(ServiceError::Conflict(
            "Stored upload ranges are invalid".to_string(),
        ));
    }
    merge_ranges(&mut ranges);

    Ok(UploadState {
        batch_id: batch_id.to_string(),
        user_id,
        total_size,
        ranges,
        finalizing: false,
        cancelled: false,
        last_activity: Instant::now(),
    })
}

fn cancelled_error() -> ServiceError {
    ServiceError::Conflict("Upload was cancelled".to_string())
}

fn remember_cancelled(cancelled: &mut VecDeque<CancelledUpload>, upload: CancelledUpload) {
    let now = upload.cancelled_at;
    cancelled.push_back(upload);

    while cancelled.len() > MAX_CANCELLED_UPLOADS
        || cancelled.front().is_some_and(|oldest| {
            now.saturating_duration_since(oldest.cancelled_at) >= CANCELLED_UPLOAD_MEMORY
        })
    {
        cancelled.pop_front();
    }
}

async fn is_cancelled(output_file: &Path, batch_id: &str, user_id: i32) -> bool {
    CANCELLED_UPLOADS.lock().await.iter().any(|upload| {
        upload.output_file == output_file
            && upload.user_id == user_id
            && upload.batch_id == batch_id
            && upload.cancelled_at.elapsed() < CANCELLED_UPLOAD_MEMORY
    })
}

async fn remove_if_exists(path: &Path) -> Result<(), ServiceError> {
    match fs::remove_file(path).await {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// Tells whether files left by an earlier server run belong to this upload.
async fn is_stored_upload(
    metadata_file: &Path,
    batch_id: &str,
    user_id: i32,
    total_size: u64,
) -> bool {
    let Ok(data) = fs::read(metadata_file).await else {
        return false;
    };

    serde_json::from_slice::<PersistedUpload>(&data).is_ok_and(|stored| {
        stored.user_id == user_id
            && stored.total_size == total_size
            && stored.batch_id.is_none_or(|stored| stored == batch_id)
    })
}

/// Removes an unfinished upload of this user together with its files. Uploads of others, uploads under another
/// batch id and files that are already complete stay untouched.
pub(super) async fn cancel_upload(
    total_size: u64,
    output_file: &Path,
    batch_id: &str,
    user_id: i32,
) -> Result<(), ServiceError> {
    // Holding this until the files are gone keeps late chunks and the next upload from starting in between.
    let _creation_guard = UPLOAD_CREATION.lock().await;
    remember_cancelled(
        &mut *CANCELLED_UPLOADS.lock().await,
        CancelledUpload {
            output_file: output_file.to_path_buf(),
            user_id,
            batch_id: batch_id.to_string(),
            cancelled_at: Instant::now(),
        },
    );

    let temp_file = uploading_path(output_file);
    let metadata_file = metadata_path(&temp_file);
    let upload = UPLOADS.lock().await.get(output_file).cloned();
    if let Some(upload) = upload {
        let mut state = upload.state.lock().await;
        if state.user_id != user_id
            || state.batch_id != batch_id
            || state.total_size != total_size
            || state.finalizing
        {
            return Ok(());
        }
        state.cancelled = true;
        drop(state);
        remove_tracked_upload(output_file, &upload).await;
    } else if !is_stored_upload(&metadata_file, batch_id, user_id, total_size).await {
        return Ok(());
    }

    // The metadata goes last: with it a failed removal can be repeated.
    remove_if_exists(&temp_file).await?;
    remove_if_exists(&metadata_file).await?;
    info!("Upload cancelled: {output_file:?}");

    Ok(())
}

pub(super) async fn get_or_create_upload(
    total_size: u64,
    output_file: &Path,
    batch_id: &str,
    user_id: i32,
) -> Result<Upload, ServiceError> {
    prune_inactive_uploads().await;
    if let Some(upload) = active_upload(output_file, batch_id, user_id, total_size).await? {
        return Ok(upload);
    }

    let _creation_guard = UPLOAD_CREATION.lock().await;
    if let Some(upload) = active_upload(output_file, batch_id, user_id, total_size).await? {
        return Ok(upload);
    }
    if is_cancelled(output_file, batch_id, user_id).await {
        return Err(cancelled_error());
    }
    if fs::try_exists(output_file).await? {
        return Err(ServiceError::Conflict(format!(
            "File '{}' already exists",
            output_file.display()
        )));
    }

    let temp_file = uploading_path(output_file);
    let metadata_file = metadata_path(&temp_file);
    let state = if fs::try_exists(&metadata_file).await? {
        let data = fs::read(&metadata_file).await?;
        let persisted = serde_json::from_slice::<PersistedUpload>(&data).map_err(|error| {
            ServiceError::Conflict(format!("Invalid upload resume metadata: {error}"))
        })?;
        let state = restored_state(persisted, batch_id, user_id, total_size)?;

        if let Some(last_end) = state.ranges.iter().map(|range| range.end).max() {
            let temp_size = fs::metadata(&temp_file)
                .await
                .map(|metadata| metadata.len());
            if temp_size.is_err() || temp_size.is_ok_and(|size| size < last_end) {
                return Err(ServiceError::Conflict(
                    "Incomplete upload data does not match its resume metadata".to_string(),
                ));
            }
        }

        state
    } else {
        if fs::try_exists(&temp_file).await? {
            return Err(ServiceError::Conflict(format!(
                "Incomplete upload '{}' has no resume metadata",
                temp_file.display()
            )));
        }

        UploadState {
            batch_id: batch_id.to_string(),
            user_id,
            total_size,
            ranges: Vec::new(),
            finalizing: false,
            cancelled: false,
            last_activity: Instant::now(),
        }
    };

    let upload = Upload {
        state: Arc::new(Mutex::new(state)),
        temp_file,
        metadata_file,
    };
    UPLOADS
        .lock()
        .await
        .insert(output_file.to_path_buf(), upload.clone());
    info!("Start or resume uploading: {output_file:?}");

    Ok(upload)
}

pub(super) async fn write_upload_chunk(
    upload: &Upload,
    start: u64,
    end: u64,
    chunk_data: &[u8],
) -> Result<bool, ServiceError> {
    let mut state = upload.state.lock().await;
    if state.cancelled {
        return Err(cancelled_error());
    }
    state.last_activity = Instant::now();

    if state.finalizing {
        return Ok(false);
    }

    let already_written = state
        .ranges
        .iter()
        .any(|range| range.start <= start && range.end >= end);
    if !already_written {
        let mut file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&upload.temp_file)
            .await?;
        file.seek(SeekFrom::Start(start)).await?;
        file.write_all(chunk_data).await?;
        file.flush().await?;
        file.sync_data().await?;

        state.ranges.push(start..end);
        merge_ranges(&mut state.ranges);
        persist_upload(upload, &state).await?;
    }

    if is_upload_complete(&state.ranges, state.total_size) {
        state.finalizing = true;
        return Ok(true);
    }

    Ok(false)
}

pub(super) async fn received_ranges(upload: &Upload) -> Vec<(u64, u64)> {
    let mut state = upload.state.lock().await;
    state.last_activity = Instant::now();

    // All bytes are here, but the file still has no final name. It gets one with the next chunk, so ask for the last.
    if is_upload_complete(&state.ranges, state.total_size) && !state.finalizing {
        let end = state.total_size - 1;

        return if end > 0 { vec![(0, end)] } else { Vec::new() };
    }

    state
        .ranges
        .iter()
        .map(|range| (range.start, range.end))
        .collect()
}

async fn remove_tracked_upload(output_file: &Path, upload: &Upload) {
    let mut uploads = UPLOADS.lock().await;
    if uploads
        .get(output_file)
        .is_some_and(|current| Arc::ptr_eq(&current.state, &upload.state))
    {
        uploads.remove(output_file);
    }
}

async fn move_into_place(output_file: &Path, temp_file: &Path) -> Result<(), ServiceError> {
    if fs::try_exists(output_file).await? {
        return Err(ServiceError::Conflict(format!(
            "File '{}' already exists",
            output_file.display()
        )));
    }

    Ok(fs::rename(temp_file, output_file).await?)
}

pub(super) async fn finalize_upload(
    output_file: &Path,
    upload: &Upload,
) -> Result<(), ServiceError> {
    if let Err(error) = move_into_place(output_file, &upload.temp_file).await {
        upload.state.lock().await.finalizing = false;
        return Err(error);
    }

    remove_tracked_upload(output_file, upload).await;
    if let Err(error) = fs::remove_file(&upload.metadata_file).await
        && error.kind() != std::io::ErrorKind::NotFound
    {
        error!("Failed to remove upload metadata: {error}");
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_directory() -> PathBuf {
        std::env::temp_dir().join(format!(
            "ffplayout-upload-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ))
    }

    #[test]
    fn merges_overlapping_adjacent_and_contained_ranges() {
        let mut ranges = vec![8..10, 0..4, 3..6, 6..8, 2..3, 12..14];

        merge_ranges(&mut ranges);

        assert_eq!(ranges, vec![0..10, 12..14]);
        assert!(!is_upload_complete(&ranges, 14));
        assert!(is_upload_complete(&[0..7, 7..14], 14));
    }

    #[test]
    fn rejects_invalid_upload_metadata_and_ranges() {
        assert!(validate_upload_metadata(0, "batch").is_err());
        assert!(validate_upload_metadata(1, "").is_err());
        assert!(validate_chunk(3, 3, 6, 0).is_err());
        assert!(validate_chunk(0, 4, 6, 3).is_err());
        assert!(validate_chunk(4, 7, 6, 3).is_err());
        assert!(sanitize_upload_filename("/").is_err());
        assert!(sanitize_upload_filename("video.exe").is_err());
    }

    #[test]
    fn accepts_every_video_container_the_panel_offers() {
        for name in ["a.mp4", "a.mov", "a.webm", "a.mkv", "a.ts"] {
            assert_eq!(sanitize_upload_filename(name).unwrap(), name);
        }
    }

    #[test]
    fn limits_upload_size_and_keeps_reserve_on_disk() {
        assert!(validate_upload_metadata(12 * GIB, "batch").is_ok());
        assert!(validate_upload_metadata(12 * GIB + 1, "batch").is_err());

        assert!(ensure_space_for_upload(22 * GIB, 12 * GIB).is_ok());
        assert!(ensure_space_for_upload(22 * GIB - 1, 12 * GIB).is_err());
        assert!(ensure_space_for_upload(5 * GIB, 12 * GIB).is_err());
    }

    #[test]
    fn reserves_only_missing_bytes_of_running_uploads() {
        let now = Instant::now();
        let state = UploadState {
            batch_id: "batch".to_string(),
            user_id: 1,
            total_size: 10,
            ranges: vec![0..3, 5..6],
            finalizing: false,
            cancelled: false,
            last_activity: now,
        };

        assert_eq!(state.reserved_space(now), 6);
        assert_eq!(state.reserved_space(now + SPACE_RESERVATION_TIMEOUT), 0);
    }

    #[test]
    fn creates_sidecar_paths_without_replacing_the_extension() {
        let output = Path::new("/media/example.mp4");
        let temp = uploading_path(output);

        assert_eq!(temp, Path::new("/media/example.mp4.uploading"));
        assert_eq!(
            metadata_path(&temp),
            Path::new("/media/example.mp4.uploading.json")
        );
    }

    #[tokio::test]
    async fn restores_ranges_and_atomically_finalizes_upload() {
        let directory = test_directory();
        fs::create_dir_all(&directory).await.unwrap();
        let output = directory.join("video.mp4");

        let upload = get_or_create_upload(6, &output, "batch-a", 7)
            .await
            .unwrap();
        assert!(!write_upload_chunk(&upload, 3, 6, b"def").await.unwrap());
        assert!(!fs::try_exists(&output).await.unwrap());
        assert!(fs::try_exists(&upload.temp_file).await.unwrap());

        remove_tracked_upload(&output, &upload).await;
        let restored = get_or_create_upload(6, &output, "batch-b", 7)
            .await
            .unwrap();
        assert_eq!(received_ranges(&restored).await, vec![(3, 6)]);
        assert!(write_upload_chunk(&restored, 0, 3, b"abc").await.unwrap());

        finalize_upload(&output, &restored).await.unwrap();
        assert_eq!(fs::read(&output).await.unwrap(), b"abcdef");
        assert!(!fs::try_exists(&restored.metadata_file).await.unwrap());

        fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn status_only_upload_does_not_create_sidecar_files() {
        let directory = test_directory();
        fs::create_dir_all(&directory).await.unwrap();
        let output = directory.join("video.mp4");

        let upload = get_or_create_upload(6, &output, "batch-a", 7)
            .await
            .unwrap();
        assert!(!fs::try_exists(&upload.temp_file).await.unwrap());
        assert!(!fs::try_exists(&upload.metadata_file).await.unwrap());

        remove_tracked_upload(&output, &upload).await;
        fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn finalizing_does_not_replace_an_existing_file() {
        let directory = test_directory();
        fs::create_dir_all(&directory).await.unwrap();
        let output = directory.join("video.mp4");

        let upload = get_or_create_upload(3, &output, "batch-a", 7)
            .await
            .unwrap();
        assert!(write_upload_chunk(&upload, 0, 3, b"new").await.unwrap());
        fs::write(&output, b"existing").await.unwrap();

        assert!(matches!(
            finalize_upload(&output, &upload).await,
            Err(ServiceError::Conflict(_))
        ));
        assert_eq!(fs::read(&output).await.unwrap(), b"existing");
        assert_eq!(fs::read(&upload.temp_file).await.unwrap(), b"new");

        remove_tracked_upload(&output, &upload).await;
        fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn failed_check_of_the_final_name_does_not_lock_the_upload() {
        let directory = test_directory();
        fs::create_dir_all(&directory).await.unwrap();
        let output = directory.join("video.mp4");
        let upload = get_or_create_upload(3, &output, "batch-a", 7)
            .await
            .unwrap();
        assert!(write_upload_chunk(&upload, 0, 3, b"new").await.unwrap());

        // A path below a regular file cannot be checked at all.
        let unreachable = upload.temp_file.join("video.mp4");
        assert!(finalize_upload(&unreachable, &upload).await.is_err());

        assert!(write_upload_chunk(&upload, 0, 3, b"new").await.unwrap());
        finalize_upload(&output, &upload).await.unwrap();
        assert_eq!(fs::read(&output).await.unwrap(), b"new");

        fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn complete_upload_without_final_name_asks_for_one_chunk_only() {
        let directory = test_directory();
        fs::create_dir_all(&directory).await.unwrap();
        let output = directory.join("video.mp4");
        let upload = get_or_create_upload(6, &output, "batch-a", 7)
            .await
            .unwrap();
        assert!(!write_upload_chunk(&upload, 0, 3, b"abc").await.unwrap());
        assert!(write_upload_chunk(&upload, 3, 6, b"def").await.unwrap());

        // The server stopped before the rename.
        remove_tracked_upload(&output, &upload).await;
        let restored = get_or_create_upload(6, &output, "batch-b", 7)
            .await
            .unwrap();
        let received = received_ranges(&restored).await;
        let missing = [(0, 3), (3, 6)]
            .into_iter()
            .filter(|(start, end)| !received.iter().any(|(a, b)| a <= start && b >= end))
            .collect::<Vec<_>>();
        assert_eq!(missing, [(3, 6)]);

        assert!(write_upload_chunk(&restored, 3, 6, b"def").await.unwrap());
        finalize_upload(&output, &restored).await.unwrap();
        assert_eq!(fs::read(&output).await.unwrap(), b"abcdef");

        fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn rejects_competing_or_incompatible_uploads() {
        let directory = test_directory();
        fs::create_dir_all(&directory).await.unwrap();
        let output = directory.join("video.mp4");

        let upload = get_or_create_upload(6, &output, "batch-a", 7)
            .await
            .unwrap();
        write_upload_chunk(&upload, 0, 3, b"abc").await.unwrap();
        assert!(matches!(
            get_or_create_upload(6, &output, "batch-b", 7).await,
            Err(ServiceError::Conflict(_))
        ));

        remove_tracked_upload(&output, &upload).await;
        assert!(matches!(
            get_or_create_upload(6, &output, "batch-b", 8).await,
            Err(ServiceError::Conflict(_))
        ));

        fs::remove_file(&upload.temp_file).await.unwrap();
        fs::remove_file(&upload.metadata_file).await.unwrap();
        fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn cancelling_removes_the_files_and_refuses_late_chunks() {
        let directory = test_directory();
        fs::create_dir_all(&directory).await.unwrap();
        let output = directory.join("video.mp4");
        let upload = get_or_create_upload(6, &output, "batch-a", 7)
            .await
            .unwrap();
        write_upload_chunk(&upload, 0, 3, b"abc").await.unwrap();

        // Twice, as a repeated request does.
        for _ in 0..2 {
            cancel_upload(6, &output, "batch-a", 7).await.unwrap();
        }

        // One chunk already held the upload, the other one arrives only now.
        assert!(write_upload_chunk(&upload, 3, 6, b"def").await.is_err());
        assert!(
            get_or_create_upload(6, &output, "batch-a", 7)
                .await
                .is_err()
        );
        assert!(!UPLOADS.lock().await.contains_key(&output));
        assert!(!fs::try_exists(&upload.temp_file).await.unwrap());
        assert!(!fs::try_exists(&upload.metadata_file).await.unwrap());

        let next = get_or_create_upload(3, &output, "batch-b", 8)
            .await
            .unwrap();
        assert!(write_upload_chunk(&next, 0, 3, b"new").await.unwrap());
        finalize_upload(&output, &next).await.unwrap();
        cancel_upload(3, &output, "batch-b", 8).await.unwrap();
        assert_eq!(fs::read(&output).await.unwrap(), b"new");

        fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn late_chunk_of_a_cancelled_upload_does_not_take_over_the_next_one() {
        let directory = test_directory();
        fs::create_dir_all(&directory).await.unwrap();
        let output = directory.join("video.mp4");
        get_or_create_upload(6, &output, "batch-a", 7)
            .await
            .unwrap();
        cancel_upload(6, &output, "batch-a", 7).await.unwrap();
        get_or_create_upload(6, &output, "batch-b", 7)
            .await
            .unwrap();

        assert!(
            get_or_create_upload(6, &output, "batch-a", 7)
                .await
                .is_err()
        );
        let next = get_or_create_upload(6, &output, "batch-b", 7)
            .await
            .unwrap();
        assert!(write_upload_chunk(&next, 0, 6, b"abcdef").await.unwrap());
        finalize_upload(&output, &next).await.unwrap();
        assert_eq!(fs::read(&output).await.unwrap(), b"abcdef");

        fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn chunks_waiting_during_a_cancellation_leave_nothing_behind() {
        let directory = test_directory();
        fs::create_dir_all(&directory).await.unwrap();
        let output = directory.join("video.mp4");
        let upload = get_or_create_upload(6, &output, "batch-a", 7)
            .await
            .unwrap();
        write_upload_chunk(&upload, 0, 2, b"ab").await.unwrap();

        // Both requests queue up behind a chunk that is being written, in either order.
        let writing = upload.state.lock().await;
        let mut cancelling = Box::pin(cancel_upload(6, &output, "batch-a", 7));
        let mut chunk = Box::pin(write_upload_chunk(&upload, 2, 4, b"cd"));
        while !is_cancelled(&output, "batch-a", 7).await {
            assert!(futures_util::poll!(&mut cancelling).is_pending());
        }
        assert!(futures_util::poll!(&mut chunk).is_pending());
        drop(writing);
        let (cancelled, _) = tokio::join!(cancelling, chunk);

        cancelled.unwrap();
        assert!(!fs::try_exists(&upload.temp_file).await.unwrap());
        assert!(!fs::try_exists(&upload.metadata_file).await.unwrap());

        fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn cancelling_spares_other_uploads_and_a_file_being_finished() {
        let directory = test_directory();
        fs::create_dir_all(&directory).await.unwrap();
        let output = directory.join("video.mp4");
        let upload = get_or_create_upload(6, &output, "batch-a", 7)
            .await
            .unwrap();
        write_upload_chunk(&upload, 0, 3, b"abc").await.unwrap();

        cancel_upload(6, &output, "batch-a", 8).await.unwrap();
        cancel_upload(6, &output, "batch-b", 7).await.unwrap();
        assert!(write_upload_chunk(&upload, 3, 6, b"def").await.unwrap());

        cancel_upload(6, &output, "batch-a", 7).await.unwrap();
        finalize_upload(&output, &upload).await.unwrap();
        assert_eq!(fs::read(&output).await.unwrap(), b"abcdef");

        fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn cancelling_after_a_restart_removes_only_own_files() {
        let directory = test_directory();
        fs::create_dir_all(&directory).await.unwrap();
        let output = directory.join("video.mp4");
        let upload = get_or_create_upload(6, &output, "batch-a", 7)
            .await
            .unwrap();
        write_upload_chunk(&upload, 0, 3, b"abc").await.unwrap();
        remove_tracked_upload(&output, &upload).await;

        cancel_upload(6, &output, "batch-a", 8).await.unwrap();
        cancel_upload(5, &output, "batch-a", 7).await.unwrap();
        cancel_upload(6, &output, "batch-b", 7).await.unwrap();
        assert!(fs::try_exists(&upload.temp_file).await.unwrap());
        assert!(fs::try_exists(&upload.metadata_file).await.unwrap());

        cancel_upload(6, &output, "batch-a", 7).await.unwrap();
        assert!(!fs::try_exists(&upload.temp_file).await.unwrap());
        assert!(!fs::try_exists(&upload.metadata_file).await.unwrap());

        // Metadata of an older version has no batch id.
        fs::write(&upload.temp_file, b"abc").await.unwrap();
        fs::write(
            &upload.metadata_file,
            br#"{"user_id":7,"total_size":6,"ranges":[[0,3]]}"#,
        )
        .await
        .unwrap();
        cancel_upload(6, &output, "batch-c", 7).await.unwrap();
        assert!(!fs::try_exists(&upload.temp_file).await.unwrap());
        assert!(!fs::try_exists(&upload.metadata_file).await.unwrap());

        fs::remove_dir_all(directory).await.unwrap();
    }

    #[test]
    fn memory_of_cancelled_uploads_is_limited() {
        let now = Instant::now();
        let mut cancelled = VecDeque::new();
        let mut remember = |cancelled_at| {
            let upload = CancelledUpload {
                output_file: PathBuf::from("video.mp4"),
                user_id: 1,
                batch_id: "batch".to_string(),
                cancelled_at,
            };

            remember_cancelled(&mut cancelled, upload);
            cancelled.len()
        };

        for _ in 0..MAX_CANCELLED_UPLOADS + 5 {
            remember(now);
        }
        assert_eq!(remember(now), MAX_CANCELLED_UPLOADS);
        assert_eq!(remember(now + CANCELLED_UPLOAD_MEMORY), 1);
    }
}
