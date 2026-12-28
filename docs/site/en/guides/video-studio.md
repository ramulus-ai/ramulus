---
title: Video Studio
description: Record or import a demo, frame two actions in one clip, cover private details, mix narration and check the exported MP4 or GIF.
section: guides
order: 8
---

# Video Studio

[简体中文](../../zh-CN/guides/video-studio.md)

In a local workspace, open **+ → Tools & commands → Video Studio** in the composer, or use the command palette. Choose a saved project, **Record** or **Import video**. If recording is unavailable, you can still import a video. Rendering needs FFmpeg and FFprobe on the Host.

## Start with a screen recording

In **Import video**, choose a library item, select **Add files** to import from this device, or **Browse workspace** to use an existing file. You can also enter a workspace-relative path. Adding one video selects it automatically if the screen track is empty. Keep the suggested project name or enter your own, then choose **Open editor** for local editing. Add microphone, system audio, camera and SRT or WebVTT tracks if you have them. Keep files imported by path in place. Studio stores generated media and library imports privately on the Host.

On Desktop, **Record** opens the floating toolbar. Check the workspace and outlined window, display or region. Adjust the region by dragging its handles or entering dimensions. Choose a countdown and frame rate, then confirm the target to start. The camera can deliver fewer frames per second than the screen.

| Before you record | What to check |
| --- | --- |
| Microphone | Turn it on, check the level and choose an input if offered. If the device disappears or two inputs have the same name, select an available input again. |
| System or app audio | Device-wide sound requires an unprotected full display. Window app audio includes **every window of that app**. A region cannot isolate its own sound. |
| Separate cursor | Opt in for an eligible window, display or region. The original pointer is hidden and verified movement and clicks are recorded separately. Brief clicks can be missed. Embedded pointers in existing footage cannot be moved independently. |
| Record shortcut hints | On a compatible Mac, opt in separately for a focused window. Only Save (`⌘S`), Undo (`⌘Z`) and Redo (`⇧⌘Z`) on verified controls are eligible. Enable **Show shortcuts in this clip** in Clip properties to display them. |
| Camera and notes | Check the actual camera resolution. Hiding the floating preview keeps the camera recording. Open the teleprompter for notes and keep the main Workbench outside the recording area. |

A window can move between displays. If a privacy mask is tied to a display, Studio blocks window recording at start and resume. Keep the mask in place and choose a display or area that you can safely record. If the window switches to a protected document during a take, check the saved portion before continuing.

The optional input tracks depend on the native driver, Screen Recording, Accessibility and privacy settings. Shortcut hints also require Input Monitoring. Secure input, text fields and uncertain focus suppress hints. The hint track stores actions and times without typed text or clipboard contents. **Anything visible on screen or audible can still be recorded.** If input isolation fails, check the saved take and permissions before recording again.

Use **Mark** to flag a moment. **Pause** closes the take and **Resume** starts a new one. **Restart and keep previous take** returns to setup. **Save & close** keeps the original. **Stop & edit** requests processing, which may apply suggested zooms. Choose **Local tools only** to process the take on the Host. If you select a writable Codex conversation, it can access the transcript and project files. If a spoken privacy marker blocks analysis and export, import a redacted copy.

## Recover an interrupted take

If the connection drops as you start or resume, recording may still be running. Choose **Check recording**. To end that take, choose **Stop and save when confirmed**. Keep Studio open until the Host replies. After a restart or with an older Host, open **Projects** and check which recording is active. Select the area again if the display changes. Pause promptly if the floating bar warns about storage.

Reopen the project on the same device and check the **screen** and **camera** times separately. Keep the originals. The Host can sometimes recover the screen through the last complete, decodable MP4 fragment. A short take or an unfinished tail may be lost. Check audio warnings and play back each retained track.

With fragment upload available, Studio saves camera data during recording. If the camera stops delivering frames, Studio requests a pause and keeps the decodable portion for review. Pause on a storage warning. Reconnect or free space before retrying, and keep the local app data until recovery finishes. Acknowledged fragments after a gap cannot extend the continuous footage.

- **Retry camera upload** checks the Host and resends missing fragments still available locally.
- **Keep confirmed camera footage** attaches the continuous portion from the start. The rest of the screen recording continues without the camera.
- **Keep screen recording** gives up the pending camera attachment for that take. Check the affected take before confirming.

**Recovered** means the project can be edited. Review the warnings before exporting. The camera lane ends at the last confirmed frame. In a split layout the screen expands when the camera ends. On a short landscape tablet, select **Camera** to see its lane alongside the video.

If the screen is unreadable, free up space and choose **Retry screen recovery**. If recovery still fails and the Host offers **Discard interrupted take**, check the project name, take number and confirmed camera time. Confirming gives up all camera fragments for that take. Earlier takes remain paused and available to save or resume. If this was the first take, Studio returns to Projects.

A pending camera decision can prevent resuming or rendering. With single-file recording the camera stops near **248 MiB per take**. Pause between sections. If attachment fails, keep Studio open or minimized while you retry or download the in-memory file. Closing the app can lose it.

When a camera file ends early, the screen fills the frame again. Check the last saved time in the interruption notice. The export report lists camera coverage and gaps for each measured take, in milliseconds from the start of that screen recording.

If the recording window disappears while starting or resuming, a compatible Desktop and Host stop the unconfirmed take after 15 seconds. Reopen the project and review the saved screen before recording again.

## Frame two actions without splitting the clip

Try a six-second demo with a button at the start and a result near the end. With a compatible Host, keep a single video clip throughout.

For precise timing, select the current time beside the playback controls, enter milliseconds and press Enter. Escape cancels the change.

1. Place the playhead at 0 ms, choose **Zoom → Add zoom**, set 2× and click the button in the preview to focus it.
2. Move to 4100 ms and add another 2× zoom. Choose the result as its focus. To pan, choose the end focus and pick a second point.
3. Drag a block or either edge, or enter exact times. A new zoom needs 300 ms of free space. Selecting an occupied point selects that zoom. Disabling it reserves its place. Choose **Smooth**, **Magnifier** or **Instant** and adjust the entry and exit times where available.
4. Drag from 2000 to 4000 ms on the **Masks and highlights** track. Pause and draw a rectangle over a private field on the recorded screen. Without a time selection, a new cover protects the whole clip. Tap overlapping boxes to select each in turn. Resize with the handles or numeric fields.

**A cover hides pixels. A highlight leaves them visible.** Covers stay at fixed source positions, so check the whole interval if the page scrolls. Add another cover where needed. Covered clicks are excluded from cursor feedback, click sounds and zoom suggestions. Review any reduction in coverage before confirming. Check speech, captions, the camera, original files, earlier exports and timeline JSON separately.

With a separate pointer track, **Suggest zooms from clicks** groups nearby clicks. Preview, accept or dismiss individual suggestions, or accept the available group in one undo step. Reset dismissed suggestions to reconsider them. Refresh after changing the edit. Without events, place zooms manually.

## Adjust the picture and captions

Use **Crop source** to reframe the screen independently of the output aspect. Reset the crop to see the original framing. Cropping provides no privacy protection. In **Camera intervals**, use **Switch at playhead** to override the default layout for a range. Check crop, mirroring, brightness and warmth against the screen and captions.

Use **Style presets** to save a look locally, preview it on another project and apply or undo it. Export or import a version 1 JSON preset to move the look. Duplicate names get a separate copy. Choose a replacement for a custom image or keep the current one. Presets omit media, timing, covers, devices and permissions.

Start with a local transcript or imported captions. In **Subtitles**, edit the clip caption. Where available, choose a dark or light background, size and position. **Highlight spoken words** requires matching word times from recognition or timed WebVTT. Studio shows sentence captions for ordinary SRT, missing word times or text that no longer matches the timing.

Keep **Subtitles** enabled in **Export settings** to include your captions. Burning them into the picture requires a compatible macOS Host. If drawing is unavailable or fails, use the separate SRT file. It preserves the text and cue times without the styling or word emphasis.

In **Edit by transcript**, compare the picture and sound before and after each proposed cut or 2× speed change. Short pauses and fillers may be cut. Long gaps may be sped up. A text cursor click is only a clue that someone was waiting for input. Check names, numbers and negatives before accepting. A sentence cut removes **picture and sound**. Keep the original or undo the edit if needed.

## Mix and listen

In **Sound**, the microphone takes priority over embedded screen audio. Camera audio is not mixed automatically. **Voice first** keeps the main track at unity and uses 0.24 (about −12.4 dB) for accompanying system or app audio. A lone source stays at unity. Muting the main track does not raise the second track.

Select a sound block to move the playhead and open its controls. Voiceovers occupy the replaced part of the main track. Select one to adjust its gain or fades. Select the background track to trim or relink it. Muted blocks remain selectable. On small screens, use the channel buttons beside **Sound** to switch tracks without moving the playhead. With keyboard focus on the timeline, use Up or Down to switch tracks. Press Enter on a block to jump to its start.

Before resuming, check the microphone and its input meter. If the input disappears during a voiceover, select it again or choose another device. When you relink shorter background audio, Studio keeps the in point and warns if the audio will end early. If the new audio ends before the in point, the original mix stays intact. If the selected interval contains no audible signal, Studio warns you before replacement. Listen to the interval or choose another input.

If you used spoken markers and lost microphone audio, save your voiceover, then choose **Check markers**. Review the video for anything private before confirming. Studio checks the remaining microphone recordings on this Host. If the check fails, check the audio files and local speech model, then retry. A private marker blocks export. After a successful check, choose **Render** separately.

- Choose **Equal** for equal gains or **Custom** for absolute project gains from −60 to +12 dB. Watch the meters and reduce gain if peaks clip. Mute, reset or **Solo** a track. Solo affects preview only. Muting a clip also silences its click sounds.
- Toggle **Reduce noise** to compare speech gaps. Choose **Record at playhead**, then **Stop and listen**. Confirm **Replace interval** only for the narration you want to replace. Restore the original or undo to go back.
- Add your own authorized background audio. Set its timeline start, source in and out, fades and level. Enable ducking to lower the background during speech. Relink missing audio. Check timing after cutting video because added audio follows the finished timeline. Switching camera layouts keeps the background level and fades continuous within a clip.

Draft preview plays the relative mix. If you normalize loudness, listen to the rendered MP4 for the final level. Retry a failed track before treating it as silence.

When reopening a project with mono recordings, compare a short export with your earlier file. Like the preview, the exporter now sends the full mono signal to each speaker. With loudness normalization off, a mono track can sound about 3 dB louder than in earlier exports.

## Save and check the export

Edits follow each clip’s source frames through trims, splits and speed changes. Whole-clip covers extend with the clip. Recheck newly exposed frames after extending a timed cover’s clip. Use **Duplicate** to copy an effect where there is room. To edit a saved, locked effect, unlock it and save first. Use **Version history & JSON** to inspect an earlier edit. Saving a restored timeline creates a new revision. If an older version would uncover protected frames, including when it rejoins two clips, review the affected times before accepting. Cancel to keep the current covers.

Review an upgrade prompt before saving advanced edits. Older clients may no longer list the project. The Host retains the previous revision. You can keep editing locally while a job runs. Unsaved drafts live in memory. On a conflict, compare the change counts and **Save draft JSON** before choosing **Edit latest version**. A JSON copy contains edit decisions and may contain private text. Keep the media separately.

With timeline focus, use Left and Right to step a frame, Shift with either arrow to move a second, and `[` or `]` to move between effects. Delete removes the selection. Escape cancels an active adjustment. On a narrow screen, open the relevant track’s controls and use the time fields for fine adjustments.

Choose **Export**, then MP4 or GIF. Expand the size estimate to check the frame count, duration and encoding. Check the audio and use **Review covers** to revisit protected intervals. **Back to editor** returns to the previous tool without starting an export. After switching Hosts, choose **Check Host again**. Use **Reset export settings** to clear unsupported output options. Resolve missing sources, pending camera footage or clips shorter than one frame before rendering.

| Format | Delivery |
| --- | --- |
| MP4 | H.264 with AAC. Choose source, landscape, portrait or square framing. Available sizes include 720p, 1080p and 4K. Choose Compact, Balanced or High quality and 30, 60 or 120 fps as supported. |
| GIF | Silent, continuously looping, targeting 12 fps. Choose a 480 or 800 pixel long edge where available. A six-second 1280 × 720 source at its own aspect and 800 pixels yields a target of 800 × 450 and 72 frames. Switching back restores MP4 settings. |

For MP4, **Share · 720p** selects Compact and **Present · 1080p** selects Balanced. The size range is an estimate. Motion and detail affect compression, and enlarging a source adds no detail. Choose **Save these settings** to keep one combination on this device.

Choose **Export MP4** or **Export GIF** in the panel and wait for the final file check. On older Hosts, use **Render** in the toolbar. If the connection drops, reopen the project to check the original job before retrying. Inspect **Master** and **Review report** for the same revision, including measured size, frame count, timing, audio and warnings. A missing optional preview can leave a usable master. An MP4 can have an AAC track with no audible sound. Check the source, mutes and levels if you expected to hear audio. Review the actual file before sharing, especially the first and last covered frames. Earlier exports without a verification record need a manual check.
