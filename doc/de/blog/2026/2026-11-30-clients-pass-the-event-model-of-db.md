<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Clients laufen durch das Eventmodell von @rljson/db

## Motivation

- Ein Hub bediente seine Clients über einen `IoServer` direkt auf seinem
  `IoMulti`. Jeder Lese- und Schreibvorgang eines Clients erreichte die
  Stores an `Db` vorbei, also konnte nichts, was sich in `Db` einhängt, ihn
  sehen oder verhindern.
- `@rljson/db` hat dafür jetzt ein Eventmodell: Hooks vor Lese- und
  Schreibvorgängen, Observer danach. Der Hub soll es nutzen, statt einen
  eigenen Weg zu behalten, damit ein Hook am Hub genauso entscheidet wie
  überall sonst.
- Der Server behält seine eigene Aufgabe: das Netzwerk, also welcher Ref
  an welchen Client geht und wie viel er gleichzeitig ausliefert.

## Strategie

- Der Hub bekommt eine `Db` über seinen Stores: `server.db`.
- Clients werden nur noch über diese `Db` bedient; der direkte Weg von
  ihrem `IoServer` auf `IoMulti` entfällt.
- Jeder Client bekommt einen eigenen `IoServer`, damit die Hooks wissen,
  welcher Client fragt.
- Ohne Hooks ändert sich nichts: das Eventmodell lässt jede Anfrage direkt
  durch.

## server.db über einem lebenden IoMulti

- `server.db` ist eine `Db` über `liveView(() => this._ioMulti)`. Das Multi
  wird neu gebaut, sobald ein Client kommt oder geht; die View folgt ihm,
  also wird die `Db` einmal erzeugt und nie umgehängt.
- Der alte Kniff, nach einem Neubau `_io` im `IoServer` auszutauschen,
  entfällt für Zeilen; für Blobs bleibt er.
- `ServerOptions.events` übergibt das Eventmodell (`DbEvents`). Ohne
  erzeugt `server.db` eines ohne Hooks. Hooks lassen sich auch später an
  `server.db.events` anmelden.

## Ein IoServer je Client

- `_refreshServers` erzeugt für jeden neuen Client
  `new IoServer(server.db.ioFor({ peer }))`, `peer` ist die Client-Id des
  Hubs, und meldet ihn auf dem Backpressure-Wrapper des Clients an.
- `IoServer` und Wrapper werden je Client zusammen gehalten, damit
  `removeSocket` genau die Handler abmeldet, die angemeldet wurden. Ein
  Client, der zurückgerollt wird, bevor er je bedient wurde, hat keinen
  `IoServer` zum Entfernen.
- Ein Verbot erreicht den Client als Fehler über `IoPeer`; ein Filter
  entfernt Zeilen aus dem, was der Client liest oder schreibt.
- Die eigenen Lese- und Schreibvorgänge des Hubs über `server.io` und
  `server.ownIo` laufen nicht durch die Hooks.

## Ergebnis

- Ein Test-Hook filtert, was ein Client liest, und verbietet, was er
  schreibt, über echte Socket.IO-Namespaces; der Hook sieht
  `{ peer: <Client-Id> }`. Ohne die Änderung schlagen diese Tests fehl.
- Alle bisherigen Tests laufen unverändert; die Abdeckung bleibt bei 100
  Prozent.
- Konstruktor und öffentliche API von `Server` bleiben gleich; `db` und
  `ServerOptions.events` sind neu.

## Aktualisierte Abhängigkeiten

- `@rljson/db`: `Db` nimmt `{ events, context }`, bietet `db.events` und
  `db.ioFor(context)`; `DbEvents`, `MockHook` für die Tests.

## Offene Punkte

- `PeerReadServer`, der den lokalen Store eines Knotens lesend an seine
  Peers ausliefert, liefert weiter am Eventmodell vorbei aus.
- Blobs (`BsServer`) deckt das Eventmodell von `@rljson/db` nicht ab.
