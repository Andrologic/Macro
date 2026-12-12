//! Short, in-memory recordings of a single visible, temporary local document.
use super::{capture, Previews, Target, UNAVAILABLE};
use crate::operate_browser::{check_caller, check_main};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Write},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{ipc::Response, Manager, Url, Webview};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

const LIMIT: Duration = Duration::from_secs(30);
const MAX_SAMPLES: usize = 120;
const MAX_INPUT: usize = 24 * 1024 * 1024;
const MAX_OUTPUT: usize = 32 * 1024 * 1024;
const MAX_PIXELS: u32 = 4096 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    Start,
    Sample,
    Discard,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    elapsed_ms: u64,
    done: bool,
}

struct Frame {
    at: Duration,
    png: Vec<u8>,
}

pub(super) struct Take {
    id: Uuid,
    url: Url,
    started: Instant,
    samples: usize,
    bytes: usize,
    size: Option<(u32, u32)>,
    frames: Vec<Frame>,
}

impl Take {
    fn new(id: Uuid, url: Url) -> Self {
        Self {
            id,
            url,
            started: Instant::now(),
            samples: 0,
            bytes: 0,
            size: None,
            frames: vec![],
        }
    }

    fn progress(&self, stopped: bool) -> Progress {
        Progress {
            elapsed_ms: self.started.elapsed().min(LIMIT).as_millis() as u64,
            done: stopped || self.started.elapsed() >= LIMIT || self.samples >= MAX_SAMPLES,
        }
    }

    fn push(&mut self, png: Vec<u8>) -> Result<Progress, String> {
        if self.progress(false).done {
            return Ok(self.progress(true));
        }
        let info = png::Decoder::new(io::Cursor::new(&png))
            .read_header_info()
            .map(|header| (header.width, header.height))
            .map_err(|_| UNAVAILABLE)?;
        if !(1..=MAX_PIXELS).contains(&info.0.saturating_mul(info.1)) {
            return Err(UNAVAILABLE.into());
        }
        self.samples += 1;
        if self.frames.last().is_some_and(|last| last.png == png) {
            return Ok(self.progress(false));
        }
        if *self.size.get_or_insert(info) != info || self.bytes + png.len() > MAX_INPUT {
            return Ok(self.progress(true));
        }
        self.bytes += png.len();
        self.frames.push(Frame {
            at: if self.frames.is_empty() {
                Duration::ZERO
            } else {
                self.started.elapsed()
            },
            png,
        });
        Ok(self.progress(false))
    }
}

// Encode one frame at a time off the UI thread. Bound the encoded output too,
// since the OS encoder and the animation encoder can compress differently.
#[derive(Default)]
struct Output(Vec<u8>);

impl Write for Output {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.0.len() + bytes.len() > MAX_OUTPUT {
            return Err(io::Error::other("Recording too large"));
        }
        self.0.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn encode(frames: Vec<Frame>, end: Duration) -> Option<Vec<u8>> {
    let count = frames.len();
    let mut frames = frames.into_iter().peekable();
    let mut output = Output::default();
    let first = &frames.peek()?.png;
    let (width, height) = png::Decoder::new(io::Cursor::new(first))
        .read_header_info()
        .ok()
        .map(|header| (header.width, header.height))?;
    let mut encoder = png::Encoder::new(&mut output, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    encoder.set_animated(count as u32, 0).ok()?;
    let mut writer = encoder.write_header().ok()?;
    while let Some(frame) = frames.next() {
        let until = frames.peek().map_or(end, |next| next.at);
        let ms = until.saturating_sub(frame.at).as_millis().clamp(50, 30000);
        writer.set_frame_delay(ms as u16, 1000).ok()?;
        let image = tauri::image::Image::from_bytes(&frame.png).ok()?;
        writer.write_image_data(image.rgba()).ok()?;
    }
    writer.finish().ok()?;
    Some(output.0)
}

struct Clip {
    id: Uuid,
    bytes: Arc<[u8]>,
}

// The review dialog masks the webview and retires its live Page. Only the
// reviewed bytes survive that transition. The client cannot supply file data.
#[derive(Default)]
pub(crate) struct Review(Mutex<Option<Clip>>);

impl Review {
    pub(crate) fn clear(&self) {
        if let Ok(mut clip) = self.0.lock() {
            *clip = None;
        }
    }

    fn bytes(&self, id: Uuid) -> Result<Arc<[u8]>, String> {
        self.0
            .lock()
            .ok()
            .and_then(|clip| {
                clip.as_ref()
                    .filter(|c| c.id == id)
                    .map(|c| c.bytes.clone())
            })
            .ok_or_else(|| UNAVAILABLE.to_owned())
    }
}

impl Target {
    async fn check_frame(&self) -> Result<(), String> {
        if self.run(serde_json::json!({ "check": true })).await? != "true" {
            return Err(UNAVAILABLE.into());
        }
        Ok(())
    }

    fn recording<T>(
        &self,
        id: Uuid,
        f: impl FnOnce(&mut Take) -> Result<T, String>,
    ) -> Result<T, String> {
        let state = self.view.state::<Previews>();
        let mut pages = state.0.lock().map_err(|_| UNAVAILABLE)?;
        let take = pages
            .get_mut(self.view.label())
            .filter(|page| page.id == self.document)
            .and_then(|page| page.recording.as_mut())
            .filter(|take| take.id == id && take.url == self.url)
            .ok_or(UNAVAILABLE)?;
        f(take)
    }
}

#[tauri::command]
pub(crate) async fn operate_browser_record(
    caller: Webview,
    label: String,
    url: Url,
    id: Uuid,
    action: Action,
) -> Result<Option<Progress>, String> {
    check_caller(&caller, &label)?;
    let previews = caller.state::<Previews>();
    if matches!(action, Action::Discard) {
        let mut pages = previews.0.lock().map_err(|_| UNAVAILABLE)?;
        if let Some(page) = pages.get_mut(&label) {
            if page.recording.as_ref().is_some_and(|r| r.id == id) {
                page.recording = None;
            }
        }
        let review = caller.state::<Review>();
        let mut clip = review.0.lock().map_err(|_| UNAVAILABLE)?;
        if clip.as_ref().is_some_and(|c| c.id == id) {
            *clip = None;
        }
        return Ok(None);
    }
    let target = Target::open(&caller, &label, url)?;
    if matches!(action, Action::Start) {
        let mut pages = previews.0.lock().map_err(|_| UNAVAILABLE)?;
        let page = pages
            .get_mut(&label)
            .filter(|p| p.id == target.document)
            .ok_or(UNAVAILABLE)?;
        if page.grant.is_some() {
            return Err(UNAVAILABLE.into());
        }
        page.recording = Some(Take::new(id, target.url.clone()));
    }
    let progress = target.recording(id, |take| Ok(take.progress(false)))?;
    if progress.done {
        return Ok(Some(progress));
    }
    target.check_frame().await?;
    let png = capture::png(&target.view).await?;
    target.check_frame().await?;
    target.recording(id, |take| take.push(png)).map(Some)
}

#[tauri::command]
pub(crate) async fn operate_browser_finish_recording(
    caller: Webview,
    label: String,
    url: Url,
    id: Uuid,
) -> Result<Response, String> {
    let target = Target::open(&caller, &label, url)?;
    target.check_frame().await?;
    let (frames, end) = target.recording(id, |take| {
        let end = take.started.elapsed().min(LIMIT);
        take.samples = MAX_SAMPLES;
        Ok((std::mem::take(&mut take.frames), end))
    })?;
    let bytes = tokio::task::spawn_blocking(move || encode(frames, end))
        .await
        .map_err(|_| UNAVAILABLE)?
        .ok_or(UNAVAILABLE)?;
    target.verify()?;
    target.recording(id, |_| {
        *caller.state::<Review>().0.lock().map_err(|_| UNAVAILABLE)? = Some(Clip {
            id,
            bytes: Arc::from(bytes.as_slice()),
        });
        Ok(Response::new(bytes))
    })
}

fn save(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("png") || ext.eq_ignore_ascii_case("apng"))
    {
        return Err(io::Error::other("Select a PNG file"));
    }
    let mut file = tempfile::NamedTempFile::new_in(
        path.parent().ok_or_else(|| io::Error::other("No folder"))?,
    )?;
    file.write_all(bytes)?;
    file.persist(path)?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn operate_browser_save_recording(
    caller: Webview,
    id: Uuid,
) -> Result<bool, String> {
    check_main(&caller)?;
    let bytes = caller.state::<Review>().bytes(id)?;
    tokio::task::spawn_blocking(move || {
        let selection = caller
            .dialog()
            .file()
            .set_parent(&caller.window())
            .add_filter("Animated PNG", &["png", "apng"])
            .set_file_name("operate.png")
            .blocking_save_file();
        let Some(file) = selection else {
            return Ok(false);
        };
        let path = file.into_path().map_err(|_| UNAVAILABLE)?;
        // A dialog can outlive the review that opened it.
        if !Arc::ptr_eq(&bytes, &caller.state::<Review>().bytes(id)?) {
            return Err(UNAVAILABLE.to_string());
        }
        save(&path, &bytes).map_err(|_| UNAVAILABLE)?;
        Ok(true)
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn image(width: u32, color: u8) -> Vec<u8> {
        let mut bytes = vec![];
        let mut encoder = png::Encoder::new(&mut bytes, width, 1);
        encoder.set_color(png::ColorType::Rgba);
        let mut writer = encoder.write_header().unwrap();
        writer
            .write_image_data(&vec![color; 4 * width as usize])
            .unwrap();
        writer.finish().unwrap();
        bytes
    }

    fn take() -> Take {
        Take::new(Uuid::new_v4(), "http://localhost:3000".parse().unwrap())
    }

    #[test]
    fn lossless_animation_preserves_timing_and_merges_unchanged_frames() {
        let mut take = take();
        assert!(!take.push(image(2, 255)).unwrap().done);
        assert!(!take.push(image(2, 255)).unwrap().done);
        assert!(!take.push(image(2, 0)).unwrap().done);
        assert_eq!(take.frames.len(), 2);
        take.frames[1].at = Duration::from_millis(780);
        let bytes = encode(take.frames, Duration::from_secs(1)).unwrap();
        let mut reader = png::Decoder::new(Cursor::new(bytes)).read_info().unwrap();
        assert_eq!(reader.info().animation_control.unwrap().num_frames, 2);
        let mut pixels = [0; 8];
        for (color, delay) in [(255, 780), (0, 220)] {
            reader.next_frame(&mut pixels).unwrap();
            assert_eq!(pixels, [color; 8]);
            let frame = reader.info().frame_control.unwrap();
            assert_eq!((frame.delay_num, frame.delay_den), (delay, 1000));
        }
    }

    #[test]
    fn geometry_memory_time_and_sample_limits_end_the_recording() {
        let mut clip = take();
        clip.push(image(2, 0)).unwrap();
        assert!(clip.push(image(3, 0)).unwrap().done);
        assert_eq!(clip.frames.len(), 1);
        assert!(encode(clip.frames, Duration::from_secs(1)).is_some());
        let mut clip = take();
        clip.bytes = MAX_INPUT;
        assert!(clip.push(image(1, 0)).unwrap().done);
        assert!(clip.frames.is_empty());
        assert!(clip.push(vec![0]).is_err());
        let mut clip = take();
        clip.samples = MAX_SAMPLES;
        assert!(clip.push(image(1, 0)).unwrap().done);
        let mut clip = take();
        clip.started -= LIMIT;
        assert!(clip.push(image(1, 0)).unwrap().done);
        assert!(clip.frames.is_empty());
    }

    #[test]
    fn only_the_current_review_can_export_an_image() {
        let id = Uuid::new_v4();
        let bytes = image(1, 255);
        let review = Review(Mutex::new(Some(Clip {
            id,
            bytes: Arc::from(bytes.clone()),
        })));
        assert!(review.bytes(Uuid::new_v4()).is_err());
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("clip.png");
        save(&path, &review.bytes(id).unwrap()).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), bytes);
        let other = temp.path().join("clip.txt");
        assert!(save(&other, &bytes).is_err());
        assert!(!other.exists());
        review.clear();
        assert!(review.bytes(id).is_err());
    }
}
