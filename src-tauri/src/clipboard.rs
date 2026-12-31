use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::{Read, Write};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use objc2::runtime::AnyObject;
use objc2_app_kit::{
    NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey, NSDeviceRGBColorSpace,
    NSGraphicsContext, NSPasteboard, NSPasteboardTypeHTML, NSPasteboardTypeRTF,
    NSPasteboardTypeTIFF, NSWorkspace,
};
use objc2_foundation::{NSData, NSDictionary, NSPoint, NSRect, NSSize, NSString};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;

/// Hash of the raw clipboard content we last captured, so the watcher skips
/// unchanged content instead of re-inserting it (images have no stable
/// textual representation to dedupe against in the DB).
static LAST_SEEN: Mutex<Option<u64>> = Mutex::new(None);

/// Tell the watcher to ignore the next poll: used right after we write our
/// own paste-back into the clipboard so it is not stored again.
pub fn mark_last_seen(bytes: &[u8]) {
    if let Ok(mut seen) = LAST_SEEN.lock() {
        *seen = Some(hash(bytes));
    }
}

fn hash(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

/// Snapshot the frontmost app — the most reliable proxy for "which app just
/// copied" (macOS exposes no public pasteboard-owner API). Best effort; the
/// paste tool's panel is non-activating so it never steals frontmost.
fn snapshot_frontmost(app: &AppHandle) -> (Option<String>, Option<String>) {
    let Some(app_) = NSWorkspace::sharedWorkspace().frontmostApplication() else {
        return (None, None);
    };
    let bundle_id = app_.bundleIdentifier().map(|s| s.to_string());
    let name = app_.localizedName().map(|s| s.to_string());
    let Some(bundle_id) = bundle_id else {
        return (None, name);
    };
    // Never attribute clips to ourselves.
    if bundle_id == app.config().identifier {
        return (None, None);
    }
    (Some(bundle_id), name)
}

/// Encode an NSImage (e.g. an app icon) as PNG and cache it under
/// <app_data_dir>/icons/<bundle_id>.png. Returns the path on success.
fn save_icon_png(app: &AppHandle, bundle_id: &str, icon: &objc2_app_kit::NSImage) -> Option<String> {
    let dir = app
        .path()
        .app_data_dir()
        .ok()?
        .join("icons");
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join(format!("{bundle_id}.png"));
    if path.exists() {
        return Some(path.to_string_lossy().into_owned());
    }
    let tiff = icon.TIFFRepresentation()?;
    let rep = NSBitmapImageRep::imageRepWithData(&tiff)?;
    let png = unsafe {
        rep.representationUsingType_properties(
            NSBitmapImageFileType::PNG,
            &NSDictionary::<NSBitmapImageRepPropertyKey, objc2::runtime::AnyObject>::new(),
        )
    }?;
    std::fs::write(&path, png.iter().collect::<Vec<u8>>()).ok()?;
    Some(path.to_string_lossy().into_owned())
}

/// Cache the icon of the app with `bundle_id` (lookup via LaunchServices).
fn cache_app_icon(app: &AppHandle, bundle_id: &str) {
    let ws = NSWorkspace::sharedWorkspace();
    let ns_bundle_id = NSString::from_str(bundle_id);
    let Some(url) = ws.URLForApplicationWithBundleIdentifier(&ns_bundle_id) else {
        return;
    };
    let Some(path_str) = url.path().map(|p| p.to_string()) else {
        return;
    };
    let icon = ws.iconForFile(&NSString::from_str(&path_str));
    let _ = save_icon_png(app, bundle_id, &icon);
}

/// Absolute path of the cached icon PNG for `bundle_id` (looks it up and
/// caches it on first use). The frontend wraps this with convertFileSrc.
pub fn app_icon_path(app: &AppHandle, bundle_id: &str) -> Option<String> {
    let path = app
        .path()
        .app_data_dir()
        .ok()?
        .join("icons")
        .join(format!("{bundle_id}.png"));
    if !path.exists() {
        cache_app_icon(app, bundle_id);
    }
    if !path.exists() {
        return None;
    }
    Some(path.to_string_lossy().into_owned())
}

fn same_as_last(bytes: &[u8]) -> bool {
    LAST_SEEN.lock().ok().map(|s| *s == Some(hash(bytes))).unwrap_or(false)
}

fn set_last_seen(bytes: &[u8]) {
    if let Ok(mut seen) = LAST_SEEN.lock() {
        *seen = Some(hash(bytes));
    }
}

fn detect_link(text: &str) -> &'static str {
    let t = text.trim();
    if t.starts_with("http://")
        || t.starts_with("https://")
        || t.starts_with("www.")
        || t.contains("://")
    {
        "link"
    } else {
        "text"
    }
}

/// Fetch the <title> of a URL so link cards can show it. Best effort; a slow
/// or failing request just yields no title.
fn fetch_link_title(url: &str) -> Option<String> {
    let full = if url.starts_with("www.") {
        format!("https://{url}")
    } else {
        url.to_string()
    };
    let resp = ureq::get(&full)
        .timeout(Duration::from_secs(4))
        .call()
        .ok()?;
    let mut buf = Vec::new();
    resp.into_reader().take(131_072).read_to_end(&mut buf).ok()?;
    let html = String::from_utf8_lossy(&buf);
    let lower = html.to_ascii_lowercase();
    let start = lower.find("<title")?;
    let gt = lower[start..].find('>')? + start + 1;
    let end = lower[gt..].find("</title")? + gt;
    let title = html[gt..end].trim();
    if title.is_empty() {
        None
    } else {
        Some(title.to_string())
    }
}

/// Fetch the page title for a freshly stored link clip and update the DB.
fn fetch_title_async(app: AppHandle, id: i64, url: String) {
    std::thread::spawn(move || {
        if let Some(title) = fetch_link_title(&url) {
            let ok = app
                .state::<Mutex<crate::db::Db>>()
                .lock()
                .ok()
                .and_then(|db| db.set_title(id, Some(&title)).ok())
                .is_some();
            if ok {
                let _ = app.emit("clips:updated", ());
            }
        }
    });
}

/// Read the image on the general pasteboard as TIFF bytes (the type macOS
/// exposes for copied images). Must run on the main thread.
fn read_tiff() -> Option<Vec<u8>> {
    let pb = NSPasteboard::generalPasteboard();
    let data = pb.dataForType(unsafe { NSPasteboardTypeTIFF })?;
    Some(data.iter().collect())
}

/// Read raw bytes of a pasteboard type (e.g. public.rtf / public.html).
fn read_pb_data(pasteboard_type: &NSString) -> Option<Vec<u8>> {
    let pb = NSPasteboard::generalPasteboard();
    let data = pb.dataForType(pasteboard_type)?;
    Some(data.iter().collect())
}

/// Read the rich text representation of the clipboard: RTF bytes, or the
/// HTML representation when no RTF is present. Must run on the main thread.
fn read_rich() -> Option<(Vec<u8>, bool)> {
    if let Some(rtf) = read_pb_data(unsafe { NSPasteboardTypeRTF }) {
        return Some((rtf, true));
    }
    read_pb_data(unsafe { NSPasteboardTypeHTML }).map(|html| (html, false))
}

/// Convert clipboard bytes between rich formats with /usr/bin/textutil
/// (macOS-native; spawn cost is negligible vs. the 500 ms poll interval).
pub(crate) fn textutil_convert(input: &[u8], from: &str, to: &str) -> Option<Vec<u8>> {
    let mut child = std::process::Command::new("/usr/bin/textutil")
        .args(["-convert", to, "-stdin", "-stdout"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    child.stdin.take()?.write_all(input).ok()?;
    let output = child.wait_with_output().ok()?;
    if !output.status.success() {
        return None;
    }
    let _ = from; // input type is inferred from the bytes
    Some(output.stdout)
}

/// A rich text capture: HTML for display, plain text for search / fallback
/// paste, and the original RTF bytes (base64) for format-preserving paste.
struct RichClip {
    html: String,
    plain: String,
    rtf_b64: String,
}

/// Build the rich clip from the raw clipboard bytes (RTF, or HTML when the
/// source only provided HTML). The same bytes are used for dedup hashing.
fn rich_from_bytes(app: &AppHandle, bytes: Vec<u8>, is_rtf: bool) -> Option<RichClip> {
    let html = if is_rtf {
        String::from_utf8_lossy(&textutil_convert(&bytes, "rtf", "html")?).into_owned()
    } else {
        String::from_utf8_lossy(&bytes).into_owned()
    };
    if html.trim().is_empty() {
        return None;
    }
    let rtf = if is_rtf {
        bytes
    } else {
        textutil_convert(html.as_bytes(), "html", "rtf")?
    };
    // Prefer the pasteboard's own plain-text representation; fall back to
    // extracting text from the RTF (some sources only write RTF).
    let plain = match app.clipboard().read_text() {
        Ok(t) if !t.trim().is_empty() => t,
        _ => textutil_convert(&rtf, "rtf", "txt")
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default(),
    };
    Some(RichClip {
        html,
        plain,
        rtf_b64: BASE64.encode(rtf),
    })
}

/// File name of a stored image under `<app_data_dir>/images`: the first
/// 16 bytes of the PNG's SHA-256. The path is the clip's `content`, i.e.
/// its identity in the DB — addressing it by content means copying the
/// same picture again yields the same path, so `Db::insert` finds (and
/// replaces) the older card instead of adding a second one, and no second
/// copy of the file is written either.
fn image_file_name(png: &[u8]) -> String {
    let digest = Sha256::digest(png);
    let hex: String = digest[..16].iter().map(|b| format!("{b:02x}")).collect();
    format!("{hex}.png")
}

/// Longest edge of a card thumbnail, in pixels. Cards are 240pt wide and
/// Retina is 2x, so 480px is exactly what the panel ever shows; the
/// preview window keeps using the original. A 3360x2100 original decodes
/// to a 28 MB bitmap per card — eleven of those per screen is what made
/// the shelf crawl (debug-harness/thumb-bench.mjs).
pub const THUMB_EDGE: usize = 480;

/// Thumbnail path for an original image path: `<name>_thumb.png` next to
/// it. Purely derived from the original's content-hash name, so there is
/// nothing to migrate and nothing can drift: the thumb either exists or
/// does not, and `thumb_for` is idempotent.
pub fn thumb_path(original: &str) -> Option<String> {
    let p = std::path::Path::new(original);
    if p.extension()?.to_str()? != "png" {
        return None;
    }
    let stem = p.file_stem()?.to_str()?;
    Some(
        p.with_file_name(format!("{stem}_thumb.png"))
            .to_string_lossy()
            .into_owned(),
    )
}

/// Scale a decoded bitmap so its longest edge is at most `edge` (never
/// upscales), and encode as PNG. None when the source is already small
/// enough — then the original IS the thumbnail and we store nothing.
///
/// MUST run on the main thread: it creates an NSGraphicsContext. The
/// `MainThreadMarker::new()?` below is a guard, not a fallback — off-main
/// it returns None and the caller must retry on main (see
/// `ensure_thumbnail`).
fn encode_thumbnail(rep: &NSBitmapImageRep, edge: usize) -> Option<Vec<u8>> {
    let w = rep.pixelsWide() as usize;
    let h = rep.pixelsHigh() as usize;
    let longest = w.max(h);
    if longest <= edge {
        return None;
    }
    let scale = edge as f64 / longest as f64;
    let tw = ((w as f64 * scale).round() as usize).max(1);
    let th = ((h as f64 * scale).round() as usize).max(1);

    // A fresh RGBA bitmap the size of the thumbnail, made the current
    // graphics context, with the full-size rep drawn into it scaled —
    // AppKit's interpolation does the downsampling.
    let mtm = objc2::MainThreadMarker::new()?;
    let thumb = unsafe {
        NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
            mtm.alloc(),
            std::ptr::null_mut(),
            tw as isize,
            th as isize,
            8,
            4,
            true,
            false,
            NSDeviceRGBColorSpace,
            0,
            0,
        )
    }?;
    let ctx = NSGraphicsContext::graphicsContextWithBitmapImageRep(&thumb)?;
    ctx.saveGraphicsState();
    NSGraphicsContext::setCurrentContext(Some(&ctx));
    let _ = rep.drawInRect(NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(tw as f64, th as f64)));
    ctx.restoreGraphicsState();

    let png = unsafe {
        thumb.representationUsingType_properties(
            NSBitmapImageFileType::PNG,
            &NSDictionary::<NSBitmapImageRepPropertyKey, AnyObject>::new(),
        )
    }?;
    Some(png.iter().collect())
}

/// Main-thread half of thumbnail generation: read, scale, write. Returns
/// the thumb path; None = small-enough original or a decode failure.
fn write_thumbnail(original: &str) -> Option<String> {
    let thumb = thumb_path(original)?;
    if std::path::Path::new(&thumb).exists() {
        return Some(thumb);
    }
    let bytes = std::fs::read(original).ok()?;
    let rep = NSBitmapImageRep::imageRepWithData(&NSData::with_bytes(&bytes))?;
    // None = the original is already ≤ THUMB_EDGE on its longest side: the
    // card should just use the original, so there is no thumb to name.
    let png = encode_thumbnail(&rep, THUMB_EDGE)?;
    std::fs::write(&thumb, &png).ok()?;
    Some(thumb)
}

/// Make sure a thumbnail exists for the image file at `original`; returns
/// its path (None when the original is small enough to be its own thumb,
/// or when it cannot be read). Thread-safe: the clipboard watcher calls
/// this from a background thread, so the drawing is hopped to the main
/// thread and awaited — the caller blocks for one encode, never longer.
pub fn ensure_thumbnail(app: &AppHandle, original: &str) -> Option<String> {
    // Fast path needs no AppKit: already there, or not a png at all.
    let thumb = thumb_path(original)?;
    if std::path::Path::new(&thumb).exists() {
        return Some(thumb);
    }
    if objc2::MainThreadMarker::new().is_some() {
        return write_thumbnail(original);
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let original = original.to_string();
    app.run_on_main_thread(move || {
        let _ = tx.send(write_thumbnail(&original));
    })
    .ok()?;
    rx.recv().ok().flatten()
}

/// One-time startup backfill: every original under `images/` that predates
/// thumbnails gets one. Runs off the main thread (the scan is I/O), while
/// the AppKit drawing is hopped to the main thread — a fresh
/// `NSGraphicsContext` must not be created off-main.
///
/// Idempotent: a thumb that exists is skipped, and an original that is its
/// own thumbnail (small enough) is recorded by writing nothing — the card
/// derives the path from the content-hash name and `onError`-falls back to
/// the original. Re-runs are therefore a cheap directory listing.
pub fn backfill_thumbnails(app: &AppHandle) {
    let dir = match app.path().app_data_dir() {
        Ok(d) => d.join("images"),
        Err(_) => return,
    };
    let handle = app.clone();
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return;
        };
        // Candidates first (cheap), then decode one at a time so the
        // main thread only ever holds one bitmap at a time.
        let mut todo: Vec<String> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !name.ends_with(".png") || name.ends_with("_thumb.png") {
                continue;
            }
            let original = path.to_string_lossy().into_owned();
            if let Some(thumb) = thumb_path(&original) {
                if !std::path::Path::new(&thumb).exists() {
                    todo.push(original);
                }
            }
        }
        let total = todo.len();
        let mut made = 0usize;
        for original in &todo {
            // ensure_thumbnail hops the drawing to main and waits, so the
            // main thread only ever holds one bitmap at a time.
            if ensure_thumbnail(&handle, original).is_some() {
                made += 1;
            }
        }
        if total > 0 {
            crate::paste::log_info(&format!(
                "[thumbnails] backfill: {made}/{total} generated in {:.1}s",
                started.elapsed().as_secs_f64()
            ));
        }
    });
}

/// Convert TIFF data to PNG bytes and write them to the app data dir.
/// Returns (absolute path of the stored original, `clips.meta` JSON).
///
/// The card thumbnail is written next to the original in the same step and
/// its path rides in `meta`, so the card needs no second IPC round-trip to
/// find it. Paste still reads `content` — the untouched original.
fn save_tiff_as_png(tiff: &[u8], app: &AppHandle) -> Result<(String, String), String> {
    let data = NSData::with_bytes(tiff);
    let rep = NSBitmapImageRep::imageRepWithData(&data)
        .ok_or_else(|| "cannot decode image".to_string())?;
    let png = unsafe {
        rep.representationUsingType_properties(
            NSBitmapImageFileType::PNG,
            &NSDictionary::<NSBitmapImageRepPropertyKey, AnyObject>::new(),
        )
    }
    .ok_or_else(|| "cannot encode png".to_string())?;

    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("images");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let bytes: Vec<u8> = png.iter().collect();
    let path = dir.join(image_file_name(&bytes));
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    let original = path.to_string_lossy().into_owned();

    // Card thumbnail path rides in meta so the card needn't derive it. The
    // thumb itself is generated off the capture path: a 7 MB screenshot
    // takes ~300 ms to downscale, and the watcher thread must get back to
    // polling — the pasteboard is durable, but a stalled watcher delays
    // the next clip. The card derives the path from the content-hash name
    // and `onError`-falls back to the original until the file lands.
    let meta = thumb_path(&original)
        .map(|t| format!("{{\"thumb\":{}}}", serde_json::to_string(&t).unwrap_or_default()))
        .unwrap_or_default();
    let handle = app.clone();
    let original_for_thumb = original.clone();
    std::thread::spawn(move || {
        let _ = ensure_thumbnail(&handle, &original_for_thumb);
    });
    Ok((original, meta))
}


/// True when the pasteboard declares a marker type (types can be declared
/// with no data, so a type-list scan is required).
fn pb_declares(pb: &NSPasteboard, marker: &str) -> bool {
    let ns_marker = NSString::from_str(marker);
    if let Some(types) = pb.types() {
        for ty in types.iter() {
            if ty == ns_marker {
                return true;
            }
        }
    }
    false
}

/// Transient/auto-generated content (password managers, clipboard
/// managers, form fillers mark their pasteboard writes).
fn is_transient(pb: &NSPasteboard) -> bool {
    [
        "org.nspasteboard.TransientType",
        "ConductorMark",
        "org.nspasteboard.AutoGeneratedType",
    ]
    .iter()
    .any(|m| pb_declares(pb, m))
}

/// Concealed/password content markers.
fn is_confidential(pb: &NSPasteboard) -> bool {
    [
        "com.apple.is-password",
        "com.apple.is-sensitive",
        "org.nspasteboard.ConcealedType",
    ]
    .iter()
    .any(|m| pb_declares(pb, m))
}

/// File URLs on the pasteboard (Finder copies). Returns the paths.
fn read_file_paths(pb: &NSPasteboard) -> Option<Vec<String>> {
    let items = pb.pasteboardItems()?;
    let file_url = NSString::from_str("public.file-url");
    let mut paths = Vec::new();
    for item in items.iter() {
        if let Some(url) = item.stringForType(&file_url) {
            let path = url.to_string();
            let trimmed = path.strip_prefix("file://").unwrap_or(&path).to_string();
            if !trimmed.is_empty() {
                paths.push(trimmed);
            }
        }
    }
    (!paths.is_empty()).then_some(paths)
}

/// File metadata (count + total size) as the clips.meta JSON.
fn file_meta(paths: &[String]) -> String {
    let total: u64 = paths
        .iter()
        .filter_map(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .sum();
    format!("{{\"fileCount\":{},\"totalSize\":{}}}", paths.len(), total)
}

/// Poll the system clipboard and store new clips (text / link / image). Runs
/// on a background thread; emits `clips:updated` whenever a clip is stored.
    pub fn spawn_watcher(app: AppHandle) {
    std::thread::spawn(move || {
        let clipboard = app.clipboard();
        loop {
            std::thread::sleep(Duration::from_millis(500));

            // Paused: capture nothing until resume.
            if crate::pause::is_paused() {
                continue;
            }
            let settings = crate::settings::load(&app);

            // Frontmost app at this instant = the app that wrote the
            // clipboard (the paste panel itself never becomes frontmost).
            let (src_app, src_name) = snapshot_frontmost(&app);
            if let Some(bundle) = &src_app {
                if settings.ignored_apps.iter().any(|b| b == bundle) {
                    continue;
                }
            }

            let pb = NSPasteboard::generalPasteboard();
            if settings.ignore_transient_content && is_transient(&pb) {
                continue;
            }
            if settings.ignore_confidential_content && is_confidential(&pb) {
                continue;
            }

            // Shared post-insert work: retention cleanup, sound, icon, event.
            fn after_insert(app: &AppHandle, src_app: &Option<String>) {
                if let (Ok(mut db), Some(cutoff)) = (
                    app.state::<Mutex<crate::db::Db>>().lock(),
                    crate::db::Db::capacity_cutoff(&crate::settings::load(app).history_capacity),
                ) {
                    let _ = db.enforce_capacity(Some(cutoff));
                }
                if let Some(bundle) = src_app {
                    cache_app_icon(app, bundle);
                }
                crate::pause::play_copy(app);
                let _ = app.emit("clips:updated", ());
            }

            // Color clip (NSPasteboardTypeColor): keep the raw archived
            // color for paste-back; preview shows a generic swatch.
            if let Some(data) = read_pb_data(unsafe { objc2_app_kit::NSPasteboardTypeColor }) {
                if !same_as_last(&data) {
                    set_last_seen(&data);
                    let meta = "{\"color\":\"#4da3ff\"}".to_string();
                    let ok = app
                        .state::<Mutex<crate::db::Db>>()
                        .lock()
                        .map(|mut db| {
                            db.insert(
                                "color",
                                "#4da3ff",
                                "#4da3ff",
                                Some(&BASE64.encode(&data)),
                                None,
                                Some(&meta),
                                src_app.as_deref(),
                                src_name.as_deref(),
                            )
                        })
                        .ok()
                        .and_then(|r| r.ok())
                        .flatten();
                    if ok.is_some() {
                        after_insert(&app, &src_app);
                    }
                }
                continue;
            }

            // File clip: public.file-url items (Finder / file managers).
            if let Some(paths) = read_file_paths(&pb) {
                let joined = paths.join("\n");
                if !same_as_last(joined.as_bytes()) {
                    set_last_seen(joined.as_bytes());
                    let meta = file_meta(&paths);
                    let content = paths[0].clone();
                    let ok = app
                        .state::<Mutex<crate::db::Db>>()
                        .lock()
                        .map(|mut db| {
                            db.insert(
                                "file",
                                &content,
                                &joined,
                                None,
                                None,
                                Some(&meta),
                                src_app.as_deref(),
                                src_name.as_deref(),
                            )
                        })
                        .ok()
                        .and_then(|r| r.ok())
                        .flatten();
                    if ok.is_some() {
                        after_insert(&app, &src_app);
                    }
                }
                continue;
            }

            // Rich text: without this, the plain text representation of a
            // styled copy would swallow it as a boring text/link clip.
            // Dedup hashes the raw RTF/HTML bytes.
            if let Some((bytes, is_rtf)) = read_rich() {
                if same_as_last(&bytes) {
                    continue;
                }
                set_last_seen(&bytes);
                let byte_len = bytes.len();
                let Some(rich) = rich_from_bytes(&app, bytes, is_rtf) else {
                    // Conversion (textutil) failed: the clip is dropped, not
                    // retried — but a capture that never reaches the history
                    // must at least leave a trace, or it looks like the
                    // watcher silently died.
                    crate::paste::log_info(&format!(
                        "[clipboard] rich capture failed ({byte_len} bytes, rtf={is_rtf}), dropped"
                    ));
                    continue;
                };
                let inserted = app
                    .state::<Mutex<crate::db::Db>>()
                    .lock()
                    .map(|mut db| {
                        db.insert(
                            "richtext",
                            &rich.html,
                            &rich.plain,
                            Some(&rich.rtf_b64),
                            None,
                            None,
                            src_app.as_deref(),
                            src_name.as_deref(),
                        )
                    })
                    .ok()
                    .and_then(|r| r.ok())
                    .flatten();
                if inserted.is_some() {
                    after_insert(&app, &src_app);
                }
                continue;
            }

            // (type, content, clips.meta) — meta is only set for images
            // (thumbnail path); every other type stores None.
            let mut captured: Option<(&'static str, String, Option<String>)> = None;

            if let Ok(text) = clipboard.read_text() {
                if !text.trim().is_empty() {
                    captured = Some((detect_link(&text), text, None));
                }
            }

            if captured.is_none() {
                if let Some(tiff) = read_tiff() {
                    if !same_as_last(&tiff) {
                        match save_tiff_as_png(&tiff, &app) {
                            Ok((path, meta)) => {
                                set_last_seen(&tiff);
                                let meta = (!meta.is_empty()).then_some(meta);
                                captured = Some(("image", path, meta));
                            }
                            Err(e) => eprintln!("[clipboard] image failed: {e}"),
                        }
                    }
                }
            } else if let Some((_, text, _)) = &captured {
                if same_as_last(text.as_bytes()) {
                    continue;
                }
                set_last_seen(text.as_bytes());
            }

            let Some((ctype, content, meta)) = captured else {
                continue;
            };
            let inserted = app
                .state::<Mutex<crate::db::Db>>()
                .lock()
                .map(|mut db| {
                    db.insert(
                        ctype,
                        &content,
                        &content,
                        None,
                        None,
                        meta.as_deref(),
                        src_app.as_deref(),
                        src_name.as_deref(),
                    )
                })
                .ok()
                .and_then(|r| r.ok())
                .flatten();
            if let Some(id) = inserted {
                if ctype == "link" && settings.link_previews {
                    fetch_title_async(app.clone(), id, content.clone());
                }
                after_insert(&app, &src_app);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::image_file_name;

    #[test]
    fn image_file_name_addresses_the_content() {
        // The same picture (same PNG bytes) always maps to the same path, a
        // different one to a different path.
        let a = image_file_name(b"png bytes of picture A");
        assert_eq!(a, image_file_name(b"png bytes of picture A"));
        assert_ne!(a, image_file_name(b"png bytes of picture B"));
        assert!(a.ends_with(".png"));
        // 16 bytes as 32 hex digits, plus the extension.
        assert_eq!(a.len(), 36);
    }

}
