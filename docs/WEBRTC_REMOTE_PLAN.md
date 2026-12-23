# Plan: LivePlay über WebRTC aus dem Internet bedienen

Status: Entwurf vom 23.12.2026, noch nichts umgesetzt. Grundlage ist
`feature/phone-remote` (Stand bfb8ddb) und der Abschnitt „Web remote“ der
[Roadmap](https://github.com/tdoukinitsas/liveplay/blob/main/ROADMAP.md).

## Ziel

LivePlay lässt sich von unterwegs im Browser bedienen, über eine direkte,
verschlüsselte WebRTC-Verbindung zum Show-Rechner. Das geht ohne Portfreigabe,
ohne eigene Domain und ohne Tunnel-Dienst.

1. Der Admin schaltet den Internetzugriff ein. Das geht nur mit eingeschalteten
   Konten.
2. LivePlay zeigt einen Join-Code, z. B. `XHF4-SD45-45DH`. Er lässt sich
   jederzeit ersetzen.
3. Man öffnet die Join-Seite, gibt den Code ein und meldet sich an.
4. Es erscheint die gewohnte Handy-Oberfläche.

**Fertig ist es, wenn** ein Handy im Mobilfunknetz eine Show auf einem Rechner
hinter einem normalen Router steuern kann und alle Tests grün sind.

## Aufbau

```
Handy-Browser ──(versiegelte Aushandlung)── Vermittler ──── LivePlay-Server
      └────────── WebRTC-Datenkanal, direkt und verschlüsselt ──────┘
```

| Baustein | Technik |
|---|---|
| WebRTC im Server | libdatachannel, mindestens 0.24.9 |
| WebRTC im Browser | eingebautes `RTCPeerConnection` |
| Vermittler | Cloudflare Worker (TypeScript) und Durable Objects mit WebSocket Hibernation |
| Krypto | libsodium, im Server schon vorhanden; im Browser als WASM (`libsodium-wrappers-sumo`) |
| Adressermittlung | STUN von Cloudflare, einstellbar |
| Relay für strenge Netze | TURN, vorbereitet, aber zunächst aus |

Unsere vcpkg-Baseline enthält libdatachannel 0.24.3. Danach wurden mehrere
Speicherfehler behoben ([Releases](https://github.com/paullouisageneau/libdatachannel/releases)),
deshalb heben wir die Version an.

## Entscheidungen

### Join-Code

- 12 zufällige Zeichen ohne I, L, O und U, also 60 Bit.
- Argon2id leitet daraus Raum-ID und Schlüssel **getrennt** ab. Der Vermittler
  sieht nur die Raum-ID. Das weicht von der Roadmap ab: Dort ist der Code
  selbst der Raumname, und der Vermittler könnte den Schlüssel nachrechnen.
- Die Aushandlung samt DTLS-Fingerabdruck wird mit XChaCha20-Poly1305
  versiegelt. So kann sich der Vermittler nicht unbemerkt dazwischenschalten.
- Der Code steht hinter `#` in der Adresse und landet damit nicht in
  Server-Logs.

### Anbindung an die bestehende API

- Anfragen gehen direkt an die vorhandenen Crow-Routen, ohne Umweg über
  Loopback. Sie tragen die Herkunft `webrtc:<id>` und gelten damit nie als
  „dieser Rechner“ (`request_is_local()`).
- **Achtung:** `crow::App::handle_full()` führt globale Middleware nicht aus,
  also auch nicht den `AuthGuard` (geprüft in Crow 1.3.2). Ein zentraler
  Einstieg muss ihn immer aufrufen.
- **Achtung:** `remote_gate_applies()` erkennt Handys am `Origin`-Header. Auf
  dem Datenkanal gibt es ihn nicht automatisch. WebRTC-Zugriffe werden deshalb
  an ihrer Herkunft erkannt und ohne eingeschaltete Konten immer abgelehnt.
- Für den WebSocket-Teil setzt ein Adapter auf `crow::websocket::connection`
  auf. Rundruf und Sitzungen lassen sich so weiterverwenden.

### Kanäle

| Kanal | Inhalt | Zustellung |
|---|---|---|
| `live` | Befehle, Zustände | zuverlässig, geordnet |
| `rest` | API-Anfragen, in 16-KiB-Stücken | zuverlässig, geordnet |
| `meters` | Pegel, Spektrum | darf verlieren, etwa 10 Hz |

**Schutz vor verspätetem GO:** Nach einem Funkloch könnte ein alter GO-Befehl
Sekunden später auslösen. Auslösende Befehle verfallen deshalb nach etwa
2 Sekunden. Stopp wird immer ausgeführt.

### Rechte aus dem Internet (Vorschlag)

Bedienen ja. Dateien, Uploads, Konten, API-Tokens und Servereinstellungen
bleiben in der ersten Version gesperrt, auch für Admins.

## Phasen

### Phase 0: Machbarkeit

- [ ] libdatachannel auf Windows, macOS (Intel und ARM) und Linux bauen, samt
      zusätzlicher Bibliotheken im Installer
- [ ] Verbindungstest mit Chrome, Firefox und Safari
- [ ] Zertifikatsprüfung unter Windows klären: libdatachannel scheint dort den
      Zertifikatsspeicher des Systems nicht zu laden

Fertig, wenn alle vier Builds laufen und ein Browser Daten austauscht.

### Phase 1: Server vorbereiten, noch ohne WebRTC

- [ ] WebSocket-Logik aus den Crow-Callbacks herauslösen
- [ ] Zentraler API-Einstieg, der den `AuthGuard` immer ausführt
- [ ] Tests für alle Sperren der Herkunft `webrtc:<id>`

Fertig, wenn die bisherigen Tests unverändert grün sind und die neuen Tests die
Sperren belegen.

### Phase 2: Code und Vermittler

- [ ] Code erzeugen, verschlüsselt speichern, widerrufen und ersetzen
- [ ] Vermittler mit einem Host pro Raum, Größen- und Ratenlimits, ohne
      gespeicherte Inhalte; läuft vorerst nur lokal mit Wrangler
- [ ] Gemeinsame Testvektoren für C++ und TypeScript

Fertig, wenn beide Seiten versiegelte Nachrichten austauschen und
Manipulationen auffallen.

### Phase 3: WebRTC im Server

- [ ] Verbindungsverwaltung, Kanäle, Obergrenze für Teilnehmer, begrenzte
      Sendepuffer
- [ ] Login-Drossel pro Verbindung, pro Konto und für alle WebRTC-Zugriffe
      zusammen; Anmeldungen im lokalen Netz bleiben unberührt
- [ ] Fernzugriff aus, Konten aus oder Code ersetzt: Alle WebRTC-Verbindungen
      enden sofort

Fertig, wenn ein Testclient sich anmeldet und eine Show steuert.

### Phase 4: Client

- [ ] Transportschicht mit zwei Varianten: bisheriges HTTP/WebSocket und
      WebRTC; fast alle Netzaufrufe liegen in `useLiveplayServer.ts`
- [ ] Automatischer Neuaufbau bei Netzwechsel (WLAN zu Mobilfunk)
- [ ] Einstellungen: Schalter, Code, QR-Code, „Code ersetzen“, verbundene
      Geräte; dazu Übersetzungen und Screenshots

Fertig, wenn die Handy-Oberfläche über beide Transportwege gleich
funktioniert.

### Phase 5: Join-Seite

- [ ] Eigener Build unter `/liveplay/remote/` mit Code-Eingabe, Anmeldung und
      verständlichen Fehlermeldungen
- [ ] Oberfläche nur von der Seite selbst laden, nie vom verbundenen Server;
      strenge Content-Security-Policy
- [ ] Anmelde-Token nur pro Tab und kürzer gültig als die heutigen 30 Tage,
      weil sich die Seite den Origin mit der Doku-Seite teilt
- [ ] Hinweis, wenn die Versionen von Server und Seite nicht zusammenpassen

Fertig, wenn der ganze Ablauf lokal vom Code bis zum GO funktioniert.

### Phase 6: Härtung und Praxistest

- [ ] Tests mit Paketverlust, hoher Latenz, Verbindungsabbruch und fehlerhaften
      Nachrichten; danach eine Sicherheitsprüfung
- [ ] Praxistest mit iPhone und Android über Mobilfunk
- [ ] Dokumentation und Datenschutzhinweis: Vermittler und STUN-Anbieter sehen
      IP-Adressen

## Risiken

- **Nicht jedes Netz erlaubt direkte Verbindungen.** Ältere und teils von
  Anbietern stammende Quellen nennen grob 10–30 %, die ein Relay brauchen. Für
  Mobilfunk fehlt eine belastbare Zahl. Wir messen das in Phase 6.
- **Chrome kann nach Zugriff aufs lokale Netz fragen.** Laut
  [Jamf](https://support.jamf.com/en/articles/12894739-chrome-local-network-access-prompts-with-jamf-trust-ztna)
  gilt das seit Chrome 146 auch für WebRTC. Test in Phase 0.
- **Kosten.** Der Vermittler sollte in den
  [Gratis-Tarif](https://freetier.wiki/services/cloudflare-durable-objects/)
  passen (rund 100.000 Anfragen pro Tag).
  [TURN](https://developers.cloudflare.com/realtime/turn/faq/) ist bis 1.000 GB
  im Monat frei, danach 0,05 $/GB. Die Zahlen stammen aus Suchergebnissen und
  müssen vor dem Einrichten geprüft werden.

## Offene Entscheidungen

| Frage | Empfehlung | Nötig bis |
|---|---|---|
| Bleiben Admin-Funktionen aus dem Internet gesperrt? | ja | Phase 1 |
| Wer sieht den Join-Code? Die Roadmap nennt alle Clients und die Konsole. | nur angemeldete Personen und die Konsole, nicht Logdateien | Phase 2 |
| Wer stellt das Cloudflare-Konto, und wo liegt die Test-Join-Seite? | offen | Phase 6 |
| Brauchen wir TURN, und wer betreibt es? | nach den Messungen entscheiden | nach Phase 6 |

Die Phasen 0 bis 5 brauchen weder kostenpflichtige Dienste noch neue Konten.
