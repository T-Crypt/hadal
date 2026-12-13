# On a phone

HADAL is made for a phone as much as a desktop. This page covers the connection, the home-screen app, one-hand
use, notifications, dictation, and sharing. For install and the first session, read [Quick start](quick-start.md).

## Connect

The phone needs an address it can reach. Pick one in the launcher or with `--access`:

- **Same Wi-Fi:** use `lan`. The address is plain http on your local network.
- **Tailnet:** use `tailscale-serve` for https at the tailnet name, or `tailscale` for plain http on the tailnet.
- **Anywhere:** use `cloudflare` for a free https quick tunnel. Anyone with the link can reach it.

Use an https address for notifications and dictation. Plain http on the local network is enough to read and steer
a session. Tailscale Serve keeps one address. A Cloudflare quick tunnel gets a new address each time the launcher
starts, so you must enable notifications again on the new address. A Cloudflare tunnel also
shows the sign-in page to anyone with the address; the owner link is still required.

The launcher prints a sign-in link and a QR code. Scan the code or open the link on the phone. The link is the
owner's key: keep it private. For other people, send an invite instead of this link. [Roles and invites](features/sessions.md)
and [SECURITY.md](../SECURITY.md) explain what each role can do.

## Add it to the home screen

HADAL is a standalone web app with an app icon, a manifest, and a service worker.

**iPhone and iPad**

1. Open HADAL in Safari.
2. Tap **Share**.
3. Tap **Add to Home Screen**, then **Add**.
4. Open HADAL from the new icon.

Add it before you turn on notifications: iOS gives push notifications only to a home-screen app.

**Android**

1. Open HADAL in Chrome.
2. Tap the three-dot menu.
3. Tap **Add to Home screen** or **Install app**, then confirm.

The installed app can receive shares from other Android apps.

## One hand

- The top bar leads back to the session list. It shows when another session needs an approval.
- The button beside the message box, or a swipe up from the box, opens the places: Files, Changes, Browser,
  Artifacts, Chat, Find, Branch, and Peeks. The session menu sits below them.
- On the conversation, swipe left for Files and right to go back. In Files, swipe right to go back.
- Drag a sheet down, or the drawer left, to close it.
- On an iPhone home-screen app, swipe in from the left edge to go back.
- Controls are a thumb's size. Small actions keep their look and take a wider tap. Tables in replies scroll
  sideways.

The message box waits for a tap on a touch screen, so the keyboard does not cover the conversation. Dictation and
Send sit beside it.

## Notifications

1. Open **Menu → Notifications** on the phone.
2. Allow notifications when the browser asks.

HADAL notifies you when it finishes, stops with an error, needs an approval, mentions you, or gets a chat message
in a session you are in. You get them only while you are not looking at that session. The home-screen icon counts
the sessions that need you.

- Notifications need an https address. Use `tailscale-serve` or `cloudflare`, or another https tunnel in front of
  `local`.
- On iPhone and iPad, add HADAL to the home screen first.
- An approval can be denied from the notification. It can be allowed there when the whole call fits on one line.
- The server signs pushes with keys in `~/.hadal/push.json`.

## Dictation

The mic beside Send dictates with the browser's speech recognition, in the browser's language. Words appear in the
box as they are heard. Dictation never sends by itself: tap the mic again, read the text, then send.

- It needs a browser with the Web Speech API: Chrome, or Safari on iOS. Firefox shows no mic.
- The browser gives a page the microphone only over https or on localhost.
- Chrome sends the audio to Google to recognise it. Safari uses Apple's speech service.
- A blocked microphone, silence, or no network shows a notice.

## Share to HADAL

On Android, after you install HADAL:

1. Share a link, text, or a screenshot from any app.
2. Pick HADAL.
3. Pick a session, or start a new one.

The link, text, or file lands in the message box with any files attached, ready for you to send. Any website can
post to the share address, so HADAL only fills the box. You still read and send the message.

## Uploads

Attach files with the picker, paste them, or drop them into the message box. Photos from an iPhone work,
including HEIC and HEIF: the server converts them to JPEG for the model and keeps the original. Images that the
model can see go straight to it. A large photo that cannot be converted says so in a notice.

## The session list

The list groups sessions by what they ask of you:

- **Needs you:** approvals, failed runs, and failed subagents.
- **Ready to read:** sessions that finished, are unread, or have new chat.
- **Working:** HADAL, a subagent, a background command, or a provider limit wait.
- **Quiet:** everything else.

Hold a row for its actions: rename, fork, pin, mark unread, share, archive, and more. Tap a row to open it.

## Leave and come back

The run lives on the server. Locking the phone, closing the tab, or losing the network does not stop it. Open the
session again and the tab catches up. A push notification brings you back when HADAL needs you.

## Security

Anyone who can steer a session can make HADAL run commands on the server, as you. Invite only people you would
trust at your keyboard. A viewer can read, react, and chat, but cannot send to HADAL, approve a call, or upload.
[SECURITY.md](../SECURITY.md) says what is protected and what is not.
