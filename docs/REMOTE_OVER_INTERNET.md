# Running a show over the internet

Somebody outside the venue's network can run the show from a browser: with a
code, without a VPN and without opening a port on the router. This page is for
whoever sets it up. How it works inside is in
[the plan](WEBRTC_REMOTE_PLAN.md).

> **Not switched on in any release yet.** There is no public matchmaker or join
> page. The settings below only appear on a server started with
> `--matchmaker <address>`.

## Setting it up

On the show computer, under **Settings → Phone Remote**:

1. Set up an account under **Settings → Accounts** for everybody who gets in.
   Without accounts, internet access can't be switched on.
2. Under **Over the Internet**, switch on **Allow access over the internet**.
   A code such as `XHF4-SD45-45DH` and a QR code appear.
3. The other person scans the QR code, or opens the join page and types the
   code, and signs in.

The code stays the same until you press **Replace Code**. Then everybody who is
connected over the internet is disconnected and the old code is worth nothing.
Do that after a show with guests, or when the code has got around.

A sign-in over the internet lasts 18 hours and belongs to one browser tab.

## What works, and what doesn't

| Over the internet | Only on the show's own network |
|---|---|
| Play, stop, GO, seek, fades | Adding cues, uploading and choosing files |
| The mixer, levels, preview on the show computer | Outputs, audio devices |
| Editing a cue: name, trim, volume, fades, what happens at its end | What a cue sends to other devices (OSC, MIDI, HTTP) |
| Saving the show that is open | Opening another show |
| Your own look and language | Accounts, API tokens, server settings |

This is the same for administrators. API tokens don't work over the internet.

## When the connection is bad

- **A start never comes late.** A command that starts something is carried out
  within two seconds of being given, or not at all, and then the page says so.
  Press again if you still want it. **Stopping always works**, however late it
  arrives.
- After about three seconds without a sign of life the page says that the
  connection is gone and connects again by itself. The show goes on playing on
  the show computer.
- In our tests with simulated mobile data a start took about 0.2 seconds. With a
  very weak signal (one packet in eight lost) it took up to a second, and joining
  about ten.
- **Somebody should be at the show computer** for anything that must not go
  wrong. No internet connection is certain.

Some networks, mostly in companies, hotels and with some mobile providers, don't
let two devices connect directly. LivePlay then says that the network doesn't let
the connection through. Another network usually helps.

## Privacy

The show, commands and passwords go directly between the browser and the show
computer, encrypted (DTLS). Nobody in between can read them. The sound stays at
the venue; it isn't sent. For the two to find
each other, others see a little:

| Who | Sees | Doesn't see |
|---|---|---|
| **The matchmaker** (a small service on Cloudflare) | The IP addresses of the show computer and of everybody who joins, when they connect, and a random-looking name for the room | The code, the show, names, passwords, and the connection details, which are sealed with a key made from the code |
| **The STUN server** (Cloudflare's, unless you choose another with `--stun`) | The IP addresses of the show computer and the browser, and when they connect | Everything else, the code and the room included |
| **Whoever hosts the join page** | The IP address of the browser that loads it | The code: it is in the part of the address after `#`, which browsers don't send |
| **The other side** | The show computer and the browser see each other's IP addresses, which can include those on the local network | |

- The matchmaker stores a fingerprint of the show computer's own key and a date,
  so that nobody else can take its room. It stores no IP addresses, and we have
  switched its request log off. As its operator, Cloudflare processes connection
  data under [its own privacy policy](https://www.cloudflare.com/privacypolicy/).
- The show computer writes sign-ins and commands into its log, as it does on the
  local network. Browsers on the internet appear in it under a random name.
- While internet access is off, the show computer contacts neither the matchmaker
  nor the STUN server.
- The browser keeps the code and the sign-in only until the tab is closed.

If you invite others, for example a crew, tell them that their IP address is
processed this way. In the EU an IP address is personal data.

## Security

- **The code alone lets nobody in.** It is needed to reach the sign-in; behind it
  is the account. Still, share it only with people who need it.
- Only enter your password if the page shows the code that is on your show
  computer. A link can carry anybody's code, and a password entered there goes to
  that person's computer.
- After five wrong passwords for an account, that account has to wait 30 seconds
  over the internet. Others, and the local network, are not affected.
- Somebody who has the code but no account can be a nuisance, for example by
  taking up attempts to join. **Replace Code** ends that.
- Use passwords that aren't used anywhere else.

## Running your own matchmaker

It is a small Cloudflare Worker, described in
[its README](../matchmaker/README.md). Set `JOIN_ORIGINS` to the address of your
join page before deploying it. Then build the join page and start the server with
the same address:

```sh
LIVEPLAY_JOIN_MATCHMAKER=wss://matchmaker.example npm run build:remote -w client
liveplay-server --matchmaker wss://matchmaker.example --join-page https://join.example/
```

The page is in `client/.output-remote/public` and can be put on any file host with
HTTPS.
