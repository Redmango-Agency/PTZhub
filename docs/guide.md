# PTZ Hub — step-by-step guide

This guide is for first-time users, even without any experience with cameras or networks. If something doesn't work, look for your case below.

*Italiano: [guida.md](guida.md)*

## Contents

- [What you need before starting](#what-you-need-before-starting)
- [First start in 3 steps](#first-start-in-3-steps)
- [The camera asks for a password](#the-camera-asks-for-a-password)
- [The camera is not in the list](#the-camera-is-not-in-the-list)
- [Camera connected with the USB cable](#camera-connected-with-the-usb-cable)
- [I see the video but the camera doesn't move](#i-see-the-video-but-the-camera-doesnt-move)
- [I don't see the video](#i-dont-see-the-video)
- [Using the controls](#using-the-controls)
- [Presets](#presets)
- [Speeds, calibration and command log](#speeds-calibration-and-command-log)
- [New versions](#new-versions)
- [Still need help](#still-need-help)

## What you need before starting

1. **The camera switched on** and connected with a network cable to the same router or switch as the PC, or with the USB cable to the PC.
2. **The camera's user name and password**, if it has one: the ones of its web page or of the maker's app (not your Windows ones). Many VISCA cameras (Tenveo, PTZOptics and similar) don't ask for one; almost all Dahua, Hikvision, Axis and similar do.
3. On first start Windows may ask whether to **allow network access** for PTZ Hub: choose **Allow** (private networks). Without it the camera search finds nothing.

## First start in 3 steps

1. **Camera.** PTZ Hub searches the network and the USB cameras by itself. Click the right one: a check runs to see whether it can move, whether exact positions can be saved and whether there is video. When the check is green, press **Use this camera**.
2. **Video.** Choose where the preview comes from: the network (recommended) or the USB cable. You can skip it if you don't need a preview.
3. **Ready.** Save the first preset: move the camera with the arrows, then **+ New preset**.

Everything can be changed later in **Settings › Camera**.

## The camera asks for a password

The check shows **“The camera asks for a user name and password”** with two boxes.

1. Type the **user** (often `admin`) and the camera **password**. Use **Show** to check you typed it right: upper and lower case matter.
2. Press **Try**. If it works you see “Signed in” and **Use this camera** becomes active. The user name and password are saved with the camera, on your PC.

**If it is refused**, these are the most common cases:

- **ONVIF is switched off in the camera** (this often happens even with the right password). Press **Open the camera page**, sign in and enable ONVIF in the network settings. Names change a little between models:
  - **Dahua**: Settings › Network › Access Platform › ONVIF › Enable. If there is “ONVIF authentication”, leave it on (see below for the password).
  - **Hikvision**: Configuration › Network › Advanced Settings › Integration Protocol › enable ONVIF, then **add an ONVIF user** (name and password) and use that one in PTZ Hub.
  - **Other makers**: look for “ONVIF” in the network or security settings.
- **The web page lets you in, PTZ Hub doesn't** (it often happens with Dahua). There are almost always two causes:
  1. **The ONVIF user has a password of its own.** On Dahua the ONVIF users are separate from the web page ones: when the web page password is changed, the ONVIF one stays the old one. Open the camera page, go to Settings › System › Account › **ONVIF User**, edit “admin” and set the same password as the web page. On Hikvision a separate ONVIF user must be created (see above).
  2. **Wrong date, time or time zone.** With the wrong time (even just daylight saving) some cameras refuse the right password. In Settings › System › General › Date & Time choose the right time zone and turn on automatic sync (NTP). From version 1.5.5 PTZ Hub already tries to make up for a wrong time by itself.

  **There is no need to turn ONVIF authentication off**: leave it on, otherwise anyone on the same network can move the camera.
- **User locked**: after a few wrong attempts many cameras lock the user for a few minutes (usually 5 to 30). PTZ Hub says so and makes few attempts: wait, check the password and try again.
- **New camera, never set up**: Dahua and Hikvision cameras must first be “activated” by choosing a password, from their web page or with the maker's app (Dahua ConfigTool, Hikvision SADP). Then come back to PTZ Hub and use that password.
- **Forgotten password**: it is reset on the camera (reset button or the maker's support). PTZ Hub cannot recover it.

You can also enter or change the user name and password later: **Settings › Camera › Access**, then **Detect again**.

## The camera is not in the list

- **Is it on and connected?** The lights on the camera's network socket should be on.
- **Same network as the PC?** PTZ Hub only searches the PC's network (shown at the top, for example `192.168.1.x`). If the camera has an address on another network (for example `192.168.0.100` while the PC is on `192.168.1.x`), change the camera address from its app or web page, or connect it to the same network.
- **Do you know the address?** Press **Enter the address by hand** and type it (for example `192.168.1.108`). You find it in the maker's app, in the router's device list or on the camera label.
- **Did Windows block PTZ Hub?** If you chose “Cancel” on the firewall prompt at first start, the search doesn't work: Windows Settings › Privacy & security › Windows Security › Firewall › Allow an app, and enable PTZ Hub for private networks.

## Camera connected with the USB cable

- Press **Camera connected over USB?** and choose the camera. “Virtual” cameras (OBS Virtual Camera, Snap Camera and similar) are not listed, because they have no head to move.
- **It only works if the camera accepts commands over USB.** Many PTZ cameras only send video over USB: the check tells you, and in that case connect it with the network cable.
- **Zoom, OBS and PTZ Hub together**: on Windows the controls work even while Zoom or OBS use the camera. The preview can be seen by one program at a time: PTZ Hub gives way to OBS and Zoom and shows the preview when the camera is free.
- **Many USB cameras (the Tenveo, for example) do not report where the head is**: over USB they only repeat the last command received, discard a command that arrives while the head is moving and ignore a value equal to the last one. So PTZ Hub (from 1.5.10) drives them “by timing”: one command at a time, the next one only when the camera has finished. Therefore:
  - “Slow” moves in small steps (about two per second) and “Fast” in longer steps: not as smooth as the remote, but no step is lost and PTZ Hub always knows where the camera is pointing;
  - a movement that has started always runs to the end: **STOP** stops arrows, zoom and whatever has not started yet, not a recall already on its way;
  - **Calibration** with these cameras takes a few seconds: it checks whether the camera reports its position and measures the zoom.
- **Remote control and PTZ Hub together**: PTZ Hub does not know when you move the camera with its remote. Frame presets with the PTZ Hub arrows (zoom is fine with the remote too) and save them from there. If you move the camera with the remote, recalling a preset brings it back to the saved spot. To put it back on the preset that is **already active** (the highlighted one), recall it again: it makes a tiny jump first, which helps it accept the command. If you had moved it a lot it may stop one step away: recall it once more and it gets there exactly. PTZ Hub also notices the remote when you change the zoom with it: then it puts the head back even when you recall another preset. A PTZ Hub arrow, after the remote, starts again from the last position PTZ Hub knows.

## Camera connected with the RS232 cable

For cameras without a network socket but with an **RS232 IN** (or VISCA IN) socket. Movement is much finer than over USB, which stays connected for the video.

1. Connect a USB–RS232 adapter to the PC and, with a suitable cable, to the camera's RS232 IN socket. The socket shape and wiring are in the camera manual.
2. In Settings › Camera choose the protocol **VISCA — RS232 cable** and the port (COM3, COM4… on Windows).
3. Press **Find the camera**: speed and address are found automatically, the camera does not move. Then **Save**.

No reply? Check that the protocol in the camera menu is VISCA and that the cable does not have TX and RX swapped.

## I see the video but the camera doesn't move

- **The check says “video only” or “without movement”**: the camera answers but has no PTZ commands (it's a fixed camera, or the control is off). Check on its web page that ONVIF or VISCA are enabled.
- **VISCA off**: on some cameras (Tenveo, PTZOptics, Avonic…) VISCA over the network must be enabled in the camera web page (look for “VISCA over IP”).
- **Camera with a password**: see [The camera asks for a password](#the-camera-asks-for-a-password).

## I don't see the video

- **Over the network**: PTZ Hub tries the most common video addresses by itself. If it doesn't find one, in **Settings › Video preview** you can choose another address or type it (it's in the camera manual, it usually starts with `rtsp://`). Many cameras ask for the password for video too: PTZ Hub uses the camera one.
- **Over USB**: if Zoom or OBS are using the camera, the preview comes back by itself when they release it.
- The preview is optional: controls and presets work without it.

## Using the controls

- **Circle with 4 arrows**: press once to move a tiny bit (to centre: PTZ Hub reads the position back to check the camera really moved), hold to move. The middle of the circle does nothing, so a wrong click never moves the camera on air.
- **Home** (small, under STOP) takes the camera back to its start position with the zoom all the way out: **hold it for half a second** (a bar fills up); a single click does nothing. From global keys, the OBS dock, Stream Deck and web addresses Home starts straight away, as before.
- **Slow / Fast**: “Slow” for precise moves (the lowest speed the camera runs smoothly; USB cameras use small, closely spaced steps), “Fast” to travel far. Zoom has its own Slow / Fast. If Slow is too slow, jerky or too fast, adjust it in Settings › Camera (see below).
- **STOP** (or the `Esc` and `Space` keys) stops everything, even a preset on its way.
- **Keyboard**: arrows to move (Shift = always slow), Page Up / Page Down to zoom, `1`–`9` and `0` for presets.
- **Your own keys**: pencil on the preset › “Assign”, then press the key or combination. On its own (e.g. `Q`) it works with PTZ Hub in front; with Ctrl or Alt (e.g. `Ctrl+Alt+Q`) also with other programs in front.
- **Grid** (button at the bottom right of the preview): rule-of-thirds lines and a crosshair at the exact centre, to see whether the person is really centred. It turns on by itself while you create or edit a preset.
- **Click to centre** (next to Grid): turn it on and click the point of the preview you want in the centre, for example the speaker's face: the camera brings it there. The first times it corrects itself with two or three small steps and learns how much the picture moves at each zoom level, so it gets more precise afterwards. In the Control room it turns off after each click (a click on the preview must never move the camera on air by mistake); while editing a preset it stays on. It needs the video preview: if the preview is off, or on Windows the USB camera is in use by OBS or Zoom, the two buttons are not there and a message says so.

## Presets

- **Save**: frame the shot and press **+ New preset**. PTZ Hub waits until the camera is still and saves the exact position (left/right, up/down, zoom and focus) and the direction you arrived from. If the camera does not report every value an error appears instead of saving half a preset: try again.
- **Recall**: click the thumbnail or press `1`–`9`, `0`. The camera goes there one part at a time (for a wider shot it zooms out first and then moves, for a tighter one it moves first and then zooms in), always arrives from the same direction and at the end PTZ Hub reads the position back: an axis left off target is sent again. If it still does not get there, a warning says which one (for example “height (tilt) off by 37 units”).
- Presets saved by older versions with a missing value (for example the zoom) are still recalled, but a warning suggests saving them again.
- **Edit**: pencil on the thumbnail. Opening the editor does **not** move the camera: you can rename, reorder or delete without touching the live shot. To change the position: **Move the camera here**, adjust and **Save name and position**.
- **Reorder**: drag the thumbnails.
- Thumbnails update by themselves with the latest picture when you use them.

## Speeds, calibration and command log

**Settings › Camera** has three new parts (since 1.5.7).

- **Movement**: “Slow speed”, “Fast speed” and the two zoom speeds. With VISCA cameras the number is the camera's speed (Slow starts at 3 of 24: budget PTZ heads often do not start, or move in jerks, at 1 or 2); with the others it is a percentage. “Back to automatic” returns to the calibration values or, without calibration, the safe ones. Here is also **Always arrive from the same direction** (on): against the head's mechanical play, the recall goes slightly past the point when needed and always reaches it from the same side, so the shot does not depend on where the camera starts. Recalls take half a second longer.
- **Calibration** (VISCA and USB cameras): **Calibrate the camera** makes the camera move on its own for about a minute and a half and measures how it really moves: the speeds it runs smoothly, the smallest step, whether it accepts zoom and movement together, mechanical play and precision. It then tunes Slow, Fast, arrow clicks and recalls, and shows a summary (for example “Slow: speed 4 · Fast: 12 · recall: one axis at a time · precision ±2 units”). **Do not run it while live**: STOP, `Esc` or `Space` stop it at once. At the end the camera goes back where it was. It is also offered at the end of the first start.
- **Command log**: the latest commands sent to the camera, the replies, warnings and the saved and read values at each recall. If something is wrong, **Copy** it and send it to us together with **Copy the report** from the calibration.

## New versions

PTZ Hub checks for a new version by itself (at start and every 6 hours) and shows **Download …** at the top: it opens the page with the installer. It never installs anything by itself.

After installing, the **What's new in version …** window appears at the first start:
- at the top, if there is something to do, the **To do now** box with numbered steps (for example after 1.5.7: save your presets again and run “Calibrate the camera” when the camera is not live). The button next to each step takes you to the right place, without moving the camera;
- below, **What has changed**, in a few lines. If you skipped some versions you see what's new in all of them, latest first.

**Got it** closes it and it won't come back until the next version; Esc closes it (and stops the camera, as always) but it comes back at the next start. You can open it again any time from Settings › General › **What's new in this version** (on the Mac also from the Help menu). It does not appear on a fresh install. It does not open in the Compact and Side views: it appears when you go back to the Full view.

## Still need help

Open an issue on GitHub with the camera model, how it is connected (network or USB), a photo of the message and, if you can, the command log and the calibration report (Settings › Camera): <https://github.com/Redmango-Agency/PTZhub/issues>
