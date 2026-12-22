# Inventar

Stock-taking app: counters scan or search products on their phone and enter quantities; the admin consolidates, cleans up and exports the results on a PC.

- **Phone app** (`/`): access code → name → area → scan or search → quantity. Works on Android 12+ in Chrome, can be installed to the home screen, and keeps working offline. Entries are queued on the phone and sent automatically.
- **Admin** (`/admin`): Excel-like grid of every entry, grouping by product / area / counter, duplicate highlighting, inline editing, combining and deleting (with restore), a consolidated summary against expected stock, Excel/CSV export, and validation of the count into the current inventory (stock per product), with a history of validated inventories.
- **Stack:** Node 22 + Fastify + SQLite (better-sqlite3, WAL) in a single container behind Traefik. No front-end framework and no build step.

## Quick start

```bash
make setup        # creates .env with a random admin password + phone PIN (printed once)
make dev          # Docker, https://localhost:3000 (phone app) and https://localhost:3000/admin
# or without Docker (Node 22):
make install && make dev-local
```

`make help` lists all targets.

### Testing on a real phone during development

Browsers only allow the camera on HTTPS (or `localhost`), so `make dev` and `make dev-local` serve HTTPS. On the first run, `make` creates in `data/certs/`:

- `dev-ca.crt`: a local certificate authority (CA) that stays the same;
- `dev.crt`: a server certificate for `localhost` and your LAN IP, signed by that CA. It is renewed automatically when your LAN IP changes.

**Camera only:** on a phone on the same Wi-Fi, open `https://<your-ip>:3000`, then tap *Advanced → Proceed*.

**Camera and offline mode:** Chrome only runs the service worker, which opens the app and sends entries without network, when it fully trusts the certificate. "Proceed" is not enough for that. Install the CA once on each test phone:

1. Open `https://<your-ip>:3000/dev-ca.crt` on the phone (tap *Proceed* this one time) and download the file.
2. Android: *Settings → Security → More security settings → Encryption & credentials → Install a certificate → CA certificate*, then choose `inventar-dev-ca.crt`. (The menu path varies by manufacturer: search the settings for "CA certificate".)
3. Reopen `https://<your-ip>:3000`. There is no warning now.

The CA's key never leaves `data/certs/` (git-ignored). Only install it on your own test phones, and remove it under *Trusted credentials → User* when you no longer need it. Production does not need any of this, because Traefik serves a real certificate.

For plain HTTP use `make dev-http` / `make dev-local-http`. The camera then only works on `localhost`.

### Testing in the Android emulator

```bash
make dev-local-http     # or: make dev-http (Docker)
make emulator           # in a second terminal
```

`make emulator` starts the emulator if none is running, forwards the emulator's `localhost:3000` to this PC (`adb reverse`) and opens `http://localhost:3000` in its Chrome. Browsers treat `localhost` as secure, so the camera and offline mode work without installing a certificate. Use the HTTP targets: with `make dev`, the emulator doesn't trust the dev certificate, so offline mode is off.

Requirements:

- Android SDK with the emulator and at least one virtual device (Android Studio → *Device Manager*). Use an Android 12+ (API 31+) image with Google Play, so Chrome is recent and can be updated.
- Hardware virtualization: `/dev/kvm` must exist. If `grep -cE 'vmx|svm' /proc/cpuinfo` prints `0`, enable Intel VT-x / AMD SVM in the BIOS and reboot. The user who runs the emulator also needs to be in the `kvm` group.

Options: `make emulator AVD=Small_Phone_API_29` picks the device, `CAMERA=webcam0` uses the PC's webcam as the back camera, `PORT=3001` changes the port.

To scan barcodes, either use `CAMERA=webcam0` and hold a printed label (`make barcodes`) or a screen in front of the webcam, or keep the default virtual scene and load a barcode image on its wall under *Extended controls (⋯) → Camera → Virtual scene images*. In the emulator, hold Alt (Shift on some versions) and use the mouse/WASD keys to walk up to it. To test offline mode, turn off the emulator's network with `adb shell svc data disable && adb shell svc wifi disable`, then turn it back on with `enable`.

### Offline mode (phone app)

Counters can keep working without network once the phone has opened the app online one time (after the access code, name and area are entered):

- The app opens from the phone's cache. The product list and the areas are stored on the phone, so search and scanning work offline. The fallback scanner for phones without a built-in barcode detector is downloaded up front.
- Every entry is saved on the phone first. The header shows `⚠ offline · N` while entries are waiting.
- As soon as the server is reachable again, the entries are sent automatically: right away if the app is open, otherwise in the background through Chrome's background sync, even if the app was closed. Sending twice is harmless, because each entry has a unique id.
- Entries deleted on the phone while offline are also deleted on the server once the phone is back online.
- The app asks the browser for persistent storage, so Chrome does not clear unsent entries when the phone runs low on space.

## Production (VPS with Traefik)

1. Edit `.env`: set `DOMAIN`, `TRAEFIK_NETWORK` (the external Docker network Traefik is attached to), `TRAEFIK_ENTRYPOINT` and `TRAEFIK_CERTRESOLVER` to match your Traefik setup.
2. Point the domain's DNS at the VPS.
3. `make prod`

The container publishes no port: Traefik routes `Host(DOMAIN)` to port 3000 and terminates TLS. HTTP→HTTPS redirection is left to your Traefik entrypoint configuration. To run several instances on one VPS, give each its own folder and its own `APP_NAME` + `DOMAIN`.

| Command | What it does |
|---|---|
| `make prod` | build and start (detached) |
| `make logs` / `make ps` | logs / status |
| `make update` | `git pull`, then rebuild and restart |
| `make backup` | write a database copy to `data/backups/manual-*.db` |
| `make restore FILE=data/backups/x.db` | restore a backup (saves the current DB first) |
| `make down` | stop |

All data is in `./data` (`inventar.db` plus `backups/`). The app also writes an automatic backup every 24 h (`BACKUP_INTERVAL_HOURS`, keeping `BACKUP_KEEP`). Admin → Settings → *Download backup* gives you a copy on your PC.

## Workflow

1. **Admin → Products → Import CSV.** Columns are detected automatically (code, designation, barcode, supplier code, price, unit, expected stock, zone) and can be re-mapped before importing. The file may use `;`, `,` or tab as separator, in UTF-8 or Windows-1252 (Excel default).
   - Products are matched by **code**: re-importing updates existing products and adds new ones. A column mapped to “—” keeps its current values.
   - Several barcodes per product: separate them with `|`.
   - **Supplier code** (*Code fournisseur*, *Réf. fournisseur*, *Supplier code*, *Lieferantenartikelnummer*, *Bestellnummer*…): the supplier's reference of the product. A column with the supplier's name (*Fournisseur*) is not taken for it. It is in Products (*Code fournisseur*, editable), in *Nouvel article* and in the product panel, and as a column in Counts, Control (by product, by product and zone) and Inventory, and in their CSV / Excel exports. A validated inventory keeps the supplier code each product had at that time. The admin search and the phones search it too, and the phone shows it under the product name.
   - Other columns are kept as extra info.
   - **Zones** (*Zone*, *Emplacement*, *Localisation*, *Rayon*, *Lagerort*…): where the product is kept, as the zone's name or code in Zones. Several zones are separated by `|` (`Rayon 1|Réserve`). Case, accents and punctuation don't matter (`outillage a main` = `Outillage à main`). A sub-zone is written with `/` (`Réserve / Allée 1`); one that does not exist yet is counted as its nearest existing parent and is not reported as unknown. The product then appears in those zones on the Plan 3D before anyone counts it. After the import, a message lists the zone names of the file that match no zone.
   - In Products, a product in several zones (listed in its zones, holding stock or counted there) has an arrow and a zone count next to its code. Click either to open a panel under the row: its zones as a small tree, each with its stock there, its share of the product's stock, the count in progress (*en cours*) and *hors liste* for a zone that is not among its zones. *Sans zone* holds stock without a zone. The panel belongs to the row, not to a column, so moving or hiding columns does not affect it, and it stays on the left when the table scrolls sideways. Open panels stay open when the list reloads.
   - In Products, double-click a *Zones* cell to tick the zones of a product (several allowed). Names that match no zone are shown in amber. Renaming a zone renames it in the products too.
   - If Excel has turned barcodes into `4.00638E+12`, the preview warns you: format the column as *Text* and export again.
2. **Admin → Areas:** add the areas, one per line. A `/` makes a sub-zone: `Réserve / Allée 1 / Étagère B` (see [Zones within zones](#zones-within-zones)).
3. **Admin → Settings:** set the counter access code and share the phone URL.
4. **Counters** open the URL in Chrome, enter the code, their name and their area, then scan or search. They can:
   - count the same product as many times as needed;
   - count unknown barcodes (the admin can assign them to a product later);
   - type the quantity on the built-in number pad, including sums like `12+7` or `4×12` (× and ÷ are worked out before + and −); clear it with the × in the display, the *Effacer* key or a long press on ⌫;
   - **count by weight** with ÷: weigh the screws and divide by the weight of one, e.g. `1250÷2,5` = 500, or weigh 10 of them: `1250÷25×10` = 500. A division gives whole pieces: `1253÷2,5` shows `= 501,2 ≈` and saves 501. On a keyboard, `/` types ÷;
   - undo an entry right after saving it (*Annuler* in the message);
   - delete their own entries from “Mes saisies”: swipe left or tap, then confirm; *Annuler* puts a deleted entry back;
   - open the menu (their name, top left) to see their totals, change area or name, switch light/dark theme, sync now or end the session;
   - record a **sale** while the shop stays open: switch the quantity sheet to *Vente (−)* and type the number sold. It is saved as a negative quantity with the note “Vente”. The switch stays on for that phone until it is switched back.
     Only record sales of products that were **already counted**: a product sold before it was counted is already missing from the shelf. The admin flags such sales with ⚠.

   Bluetooth/USB barcode scanners that type like a keyboard also work in the search field (barcode + Enter).
5. **Admin → Counts:**
   - Select entries with the tick boxes in the first column (each tick adds a row; Shift+tick selects every row from the last tick; the header box selects all filtered rows or clears the selection), or click rows (Shift+click selects a range). Double-click a cell to edit counter, area, product code, quantity or note.
   - A coloured bar at the left of a row marks the same product counted more than once in one area (yellow), the same counter entering the same quantity twice, which is likely a double scan (orange), and unknown barcodes (red).
   - *Combine selected* merges entries of one product into a single entry. *Delete* removes entries. Originals are kept and can be restored with *Show deleted*.
   - Sales (negative quantities) carry a blue *vente* tag; the *Ventes* chip lists only them. Totals are net (counted − sold). The admin can also type a negative quantity.
   - Unknown barcode: click *Créer* in its Code cell, or type a product code into the cell (or into *New entry*). If no product has that code, the admin is asked whether to create it. A new product is linked to every unknown entry with a matching barcode.
6. **Admin → Contrôle** (checking the count in progress, before validation): totals per product (with expected stock, *Attendu*, and the difference), per product and area, per area, or per counter. For products and areas, choose *Counted*, *Not counted* or *All*. *Compté (net)* is counted minus sold; *Ventes* shows what was sold during the count. *Export Excel* writes all these views plus the raw entries into one workbook.
7. **Find anything:** *Ctrl K* (⌘K on a Mac), or the search box in the sidebar, opens a search over products and commands (open a tab, filter counts, show sales, export…). Picking a product opens its **panel**: net count against expected stock, sales, value, totals per area next to the stock of each zone, and every entry with who counted it and when. The panel can show its entries in Counts, edit the product or add an entry. The panel also opens from a product's name in Counts, from a row in Contrôle or from the arrow at the start of a row in Products.
8. **Admin → Areas → Avancement:** one card per area with entries, products, value, who is counting and when the last entry came in. *En cours* means an entry in the last 10 minutes. Click a card to see its entries. With sub-zones, the cards are grouped by zone (see [Zones within zones](#zones-within-zones)). *Gestion* is the area list: tick zones (Shift+tick for a range, the header box for all filtered rows) and *Supprimer* in the bar at the bottom, or *Tout supprimer* (type SUPPRIMER to confirm). As for a single zone, a zone that has counts is only deactivated, so no count loses its zone; deleted zones also leave the 3D map. The sidebar sets the theme (auto, light, dark).
9. **Admin → Areas → Plan 3D:** the building's floors stacked in 3D, each zone coloured by its counting state (grey not started, blue started, green counted in the last 10 minutes; storage zones are hatched). Hover a zone for its figures, click it for its panel, double-click it to see its entries. Drag to turn, Shift+drag or right-drag to move, wheel to zoom. The floor list brings one floor forward (the floors above lift away); *Vente / Réserve* highlights the sales floor or the storage; the slider sets the gap between floors. See [Zone map](#zone-map-plan-3d) for drawing and DXF import.
10. **Tables:** every column has a filter. Number columns take `5`, `>0`, `<=10`, `<>0` or a range `2..8`. The columns button shows or hides columns. To change the order, drag a column header, or drag a line in the columns menu. Choice and order are kept in this browser, per table (and per Contrôle view); *Réinitialiser* in the menu brings back the defaults. In Counts the default order puts what was counted first: code, name, quantity, then area, counter and date. *Clear filters* resets the filters.
11. **Validate the count → current inventory (Admin → Inventaire).** When counting is finished and checked, click *Valider l'inventaire*. The dialog first lists what still needs attention:
    - entries with an unknown barcode, which go into no stock;
    - products with a negative total (more sold than counted);
    - when the last entry came in, so you can make sure every phone has sent everything.

    Then choose what happens to **what was not counted**, products and zones: *set it to 0* (full inventory) or *keep its stock* (partial inventory, e.g. only some areas). On validation:
    - the database is backed up (`data/backups/before-validate-*.db`);
    - **stock is kept per zone.** In each zone where a product was counted, its stock in that zone becomes the net count there (counted − sold). Its other zones keep their stock in a partial inventory, and go to 0 in a full one. So a product kept in *Rayon 1* and *Réserve* and counted only in *Réserve* keeps its *Rayon 1* stock. A zone where the product only has sales keeps its stock minus what was sold;
    - zones are exact names: *A* and *A / Regal 20* are two zones. Counting in *A / Regal 20* does not change the stock of *A*, which changes only when *A* itself is counted (or in a full inventory);
    - the product's **stock is the sum of its zones**, visible in Products → *Stock*. The stock cannot be typed in Products (nor in *Nouvel article*): it only changes by validating a count, or moves between zones by a transfer (below). A stock imported from a CSV has no zone: it is replaced by the count as soon as the product is counted somewhere. Importing a new stock for a product clears its zone stocks, as the total no longer says where it lies;
    - a snapshot of every product is kept: stock, price, value, net count, sales, stock before and difference. Later changes to products do not alter it;
    - the entries are archived with the inventory and *Comptages* is empty again, ready for the next count. The stock just validated becomes the expected stock (*Attendu*) of that next count.

    The **Inventaire** tab shows the current inventory: value, quantity and one line per product, filterable by *Comptés*, *Non comptés* and *Écarts* (stock changed). A product in several zones has an arrow next to its code that opens its zones under the line: for each zone, the stock before the validation (*Avant*), the net count there (*Compté*), the stock after and its share. A zone that was not counted is tagged *gardé* (partial inventory) or *mis à 0* (full inventory), and stock without a zone replaced by the count is tagged *remplacé*. Inventories validated before stock was kept per zone show the zones where the product was counted. Earlier inventories are in the list at the top left. Each one exports to Excel or CSV. *Annuler la validation* (latest inventory only) puts back the stocks from before, zone stocks included, and returns its entries to *Comptages*.

    **Zones follow the count:** validating also sets each counted product's zones to the zones that hold its stock (largest first): the zones where it was counted, plus, in a partial inventory, the zones that kept their stock. The Plan 3D and Products show them there afterwards, ready for the next count. A product counted without a zone keeps its zones. The validation dialog says how many products change zone, and the inventory keeps the zones in its *Zones* column (also in the export). *Annuler la validation* puts the zones back too, except the ones changed by hand since. Phones keep working during and after validation: entries that arrive after it start the next count.
    **Transfers (admin only):** after a validation, stock can be moved from one zone to another, for example a delivery that arrived during the count. Workers leave it on the dock zone (e.g. *Quai / Réception*), which is counted like any other zone. Once the count is validated, the admin moves it to its shelf:
    - in Products, the ⇄ button in the *Stock* cell (shown on hover), the ⇄ of a zone in the product's zone panel, or *Transférer* in the product panel (*Par zone*);
    - the dialog picks the source zone (or *Sans zone*: stock with no zone), the destination zone, the quantity (all of the source by default) and an optional note (delivery note, reason), and shows both zones before → after. It cannot move more than the source holds;
    - the product's total stock does not change. The destination is added to its zones, and a source left empty is removed;
    - a product with entries in the count in progress cannot be transferred: its count decides its stock. Validate first;
    - every transfer is kept in the product panel under *Transferts* (date, zones, quantity, note). *Annuler* moves the stock back and marks the transfer cancelled. The transfer stays in the list. A transfer can only be cancelled until the next validation, and while the destination still holds the quantity;
    - *Annuler la validation* is refused while transfers made after that validation are still in effect: cancel them first. Inventories keep their own stock snapshot, so a transfer never changes a validated inventory.
12. **Abandon a count:** Settings → *Abandonner le comptage* deletes the entries not yet validated (after an automatic backup). Validated inventories, products and areas stay.
   Settings → *Delete all products* (or the bin in Products) empties the product list, after a backup. Counts are kept as unknown barcodes and are linked again when matching products are imported.

## Zones within zones

A zone name can go into depth with `/`: `Réserve`, `Réserve / Allée 1`, `Réserve / Allée 1 / Étagère B`. A shop can start with a few large zones and split them later, without touching what was already counted. `/` was chosen and not `-` because a dash is common inside names and codes (`Racks A - palettes`, `A-12`).

- **Adding:** type the full path in *Gestion*, or click **+** on a zone's row to add sub-zones under it (type only the end of the name). Missing parents are created at the same time, spelled like the parents that already exist. Spaces around `/` don't matter, and neither do case and accents.
- **Gestion** shows the zones as a tree. Deleting a parent keeps its sub-zones.
- **Renaming** a parent renames its sub-zones too, and the product zones that name them. A zone cannot be moved into one of its own sub-zones.
- **Plan 3D:** a parent's shape shows the figures of the whole branch (entries, products, counters, last entry). Its side card lists the sub-zones (green dot: counted in the last 10 minutes). In the product panel, a *Sous-zone* column and a menu narrow the list to one sub-zone. Sub-zones don't need shapes of their own: a sub-zone counts as placed when its parent has a shape. A sub-zone dropped on its parent's shape gets its own 6 × 4 m shape inside it, drawn and clicked on top. The parent's label then moves aside.
- **Phone:** choosing a zone goes down level by level (*Toute la zone « Réserve »* or one of its sub-zones). The back button goes up a level. The search box finds zones at every level and shows their path.
- **Counts:** the zone filter is a search box with completion, so it stays usable with hundreds of zones. Click it to see the zone tree with the number of entries of each zone, or type a few letters of the name or code (`allée 3 rack 12`), then use ↑/↓ and Enter, or the mouse. × or *Effacer les filtres* goes back to all zones. A parent zone also shows the entries of its sub-zones. The list draws 200 zones at a time; type to narrow it down. The counter filter works the same way: each counter with their number of entries, searched by name. The *Nouvelle saisie* form and the *Regrouper* dialog choose their zone the same way. Names where the typed words are whole words come first (`allée 2 rack 7` puts *Allée 2 / Rack 7* before *Allée 1 / Rack 27*). A new entry starts in the zone of the last entry added there.
- **Avancement** groups the cards by top-level zone. Each zone with sub-zones gets a section, and the zones without sub-zones are gathered at the end under *Autres zones*. A section header shows the branch: state, how many sub-zones are started (with a bar), entries, products, value, counters and the last entry. Click the name to see the branch's entries, or the arrow to fold the section (remembered in this browser). In a section, each card shows the leaf name, with *dans …* for deeper levels. A sub-zone that has its own sub-zones covers them all (*avec N sous-zones*). When entries were made in the parent zone itself, a card shows them (*sans ses sous-zones*). The count at the top counts the zones without sub-zones, where people actually count.
- **Contrôle › Zone:** a parent's row adds up its whole branch (entries, products, quantity, value, counters, first and last count). The zones are shown as a tree, with the number of sub-zones. The totals at the bottom add up only the outermost zones shown, so no entry is counted twice, whatever the filters. The export has the same rows and, for each zone, its own figures without its sub-zones (*Saisies (zone seule)*, *Qté (zone seule)*): add those up in Excel, not the branch totals. *Article × Zone* stays per exact zone, with the product's stock in that zone (*Attendu (zone)*) and the difference. It is empty while the product's stock has no zone yet.

## Zone map (Plan 3D)

The map places the zones on the floors of the building. It is optional: zones work as before without it, and the phone app does not use it.

**Draw** (*Modifier le plan*): the map turns to a top view of one floor. Tools (left, with their key): select **V**, zone rectangle **R**, zone polygon **P**, shelving **E**, wall **M**, floor outline **C**. Corners snap to 0.5 m and to existing corners (hold Alt to place freely, Shift for straight or 45° lines). Select a shape to move it, drag a corner to reshape it, double-click an edge to add a corner, right-click a corner to remove it, Delete to remove the shape, Ctrl+Z to undo. **Several shapes:** Shift+click adds a shape to the selection (or takes it out), Shift+drag selects every shape lying entirely inside the box, Ctrl+A selects the whole floor (zones, shelving and walls, not the outline). The selection moves as one and Delete removes it all (one Ctrl+Z puts it back); the side panel can also set the type of all its zones at once. Floors are added with **+** and named and numbered in the side panel (−1 basement, 0 ground floor, 1 first floor…). Nothing is stored until *Enregistrer le plan*.

**Which zone is a shape?** Every zone shape must be assigned to a zone of the list (*Gestion*). Ways to do it:
- draw a shape: a picker opens next to it. Type to search, ↑/↓ and Enter to choose, or *Créer « … »* for a new zone (created when the map is saved). Échap leaves it for later;
- drag a zone from the side list onto a shape to assign it, or onto an empty place to drop a 6 × 4 m zone there;
- click a zone in the side list: with a shape selected, the shape gets that zone; otherwise, draw it next (the bar at the bottom says which). The list shows *à placer* for zones not on the map yet, and the floors of the others;
- double-click a shape, or *Changer* in the side panel, to change its zone.

Shapes without a zone are amber and dashed, marked *À assigner*. The banner at the top of the side panel counts them and *Suivante* goes to the next one. The map cannot be saved while one is left. A zone may have several shapes (on one or several floors).

**Products of a zone:** click a zone in the 3D view. Its products are listed in a panel under the map (× or Échap closes it):
- the products counted there, with the quantity (net) and the number of entries;
- the products whose zones include it (from the import, from Products, or from the last validation), not counted yet: *à compter*, with the product's stock in this zone and its sub-zones (*Stock zone*) and its stock in all zones (*Stock*). *aussi dans …* names its other zones. Hovering a zone shows how many products are expected in it.

The filters *Comptés*, *À compter* and *Hors liste* (counted here, but the product's zones don't include this one) narrow the list, and the search box finds a product by name, code or barcode. *compté dans …* marks a product expected here that was counted in another zone. Click a product for its details, or an unknown barcode for its entries.

**Clear or delete:** *Vider* (floor card) removes the zones, walls and shelving of the floor shown (Ctrl+Z puts them back). *Supprimer tout le plan* deletes every floor at once, after a confirmation. Zones and their counts are never deleted by the map.

**Import a DXF** (*Importer DXF*, or drop the file on the map): ASCII DXF from AutoCAD, LibreCAD, DraftSight, BricsCAD… (R12 to 2018). The file is read in the browser. The dialog lists the layers. Each layer gets a floor and a role, guessed from its name and changeable:

| Role | Layer name contains | What is used |
|---|---|---|
| Zones · vente / réserve | `ZONE` (+ `RESERVE`, `STOCK`, `STORAGE` for storage) | closed polylines; the zone's name is the text written inside it (no text: *À assigner*) |
| Murs | `MUR`, `WALL`, `CLOISON` | lines and polylines, drawn as low walls |
| Rayonnages | `RAYONNAGE`, `ETAGERE`, `RACK`, `GONDOLE`, `SHELF` | closed shapes, drawn as shelving blocks (blocks/INSERTs are expanded) |
| Contour du niveau | `CONTOUR`, `OUTLINE`, `DALLE` | the largest closed shape = the floor slab |
| Noms des zones | `TEXT`, `LABEL`, `NOM` | texts that name the zones |

The floor comes from the start of the layer name, before `_`: `N-1_…`, `N0_…`, `N1_…`, `RDC_…`, `SS_…`, `ETAGE2_…`, `R+1_…`. A file without floors in its layer names goes on one floor, which is set in the dialog. Floors drawn side by side in the file are put back on top of each other. Units come from the file (`$INSUNITS`), or are guessed and can be changed. Zones whose name matches an existing zone are linked to it, so their counts show on the map at once. *Remplacer seulement ces niveaux* keeps the other floors of the current map, for one file per floor.

**Demo:** `public/admin/demo/quincaillerie-3-niveaux.dxf` is a hardware store on three levels, 60 × 40 m:
- **basement (N-1):** storage only (timber, pallet racks, hazardous goods, paint, small parts, returns);
- **ground floor (N0):** the sales floor at the front (entrance and checkouts, tools, hardware, electrical, plumbing, paint, locks) and storage at the back (back store, loading dock);
- **first floor (N1):** sales (garden, bathroom, lighting, storage furniture, joinery, decoration), a mezzanine stock and a back store room.

The empty map offers it as *Essayer avec la démo*. `make demo-dxf` writes it again from `scripts/demo-dxf.js`.

## Look and readability

Built for shops and warehouses with poor light:
- **Font:** Atkinson Hyperlegible, designed by the Braille Institute so that look-alike characters stay distinct (0/O, 1/l/I). Codes and quantities use its monospaced version, with a slashed zero. The files are served from `public/app/fonts/` and kept offline by the phone app. No external font service is used.
- **Colour only for states:** grey surfaces and one main colour (steel blue) for actions. Green means OK, amber means attention (pending sync, duplicates, sale mode on the phone) and red means a problem (unknown barcode, error, delete).
- Larger text, stronger borders and high contrast in both the light and the dark theme.

## Sample data and barcode labels

- `samples/products-sample.csv`: 60 products (German Excel format: `;`, comma decimals, UTF-8) with valid EAN-13 barcodes. It includes one product with two barcodes and three products without a barcode.
- `samples/areas-sample.txt`: 10 areas to paste into Admin → Areas.
- `samples/barcodes.html`: printable A4 labels for these products. Print at 100 % scale, or scan straight from the screen.

Create labels for any product CSV with `make barcodes CSV=my-products.csv OUT=labels.html`.
- Valid EAN-13/EAN-8 codes are printed as EAN, other codes as Code 128.
- Products without a barcode get a Code 128 of their article code; scanning it finds the product because the app also matches article codes.

## Search

Phone and admin use the same search rules:
- Type at least **2 characters** (on the phone).
- Several words must all match, e.g. `kabel 2,5`.
- `*` is a wildcard: `r*du*` matches a word that starts with **r** followed by **du** (Reduzierstück, Rohr reduziert). A leading `*` matches anywhere: `*du*` also finds Dübel.
- A wildcard never runs from one field into another (code, name, barcode).
- Barcode + Enter in the search field opens the product directly (also works with keyboard-style hand scanners).

## What is stored per entry

Product, scanned barcode, area, counter name, quantity (decimals allowed), note, device id, phone time (`counted_at`), server receive time, and the admin's edit/delete/merge state.

## Performance notes (entry-level phones)

- The phone app is about 30 KB of plain JS/CSS. The product list is downloaded once (brotli-compressed, ETag), stored in IndexedDB and searched in memory. It is only downloaded again after the admin changes products.
- Measured with 50,000 products and the CPU throttled 6× in Chrome: about 0.8 s from cold start to ready, about 20 ms per search, and a 37 MB JS heap.
- Scanning uses Chrome's native `BarcodeDetector` (ML Kit on Android). Only phones without it, such as those without Google Play services, load the ~1 MB ZXing WebAssembly fallback. This is served by the app itself, not a CDN, and it decodes a downscaled centre band of each frame.
- The camera runs at 720p, stops when the app goes to the background, and keeps the screen awake while scanning.

## Admin on a slow connection

The admin's lists (Comptages, Contrôle, Inventaire, Articles) are loaded whole, then filtered and sorted in the browser, so a filter never waits for the network. With 20,000 products the counts list is about 1 MB compressed.

- **Nothing new, nothing sent.** Every list carries the version of the data (ETag: the number of rows written since the server started, plus writes by other processes). When nothing changed, the server answers *304* with no body (a few ms), and the table is not redrawn. Any write changes the version, so a list is never half old: it is either unchanged or sent whole. The Live refresh of Comptages (every 15 s) and coming back to a tab cost almost nothing when nobody counted meanwhile.
- **Contrôle:** *Comptés / Non comptés / Tous* filter in the browser, from one list of every product or zone: no request.
- **The last click wins.** A new request cancels the one before, and a late answer is ignored, so the table always matches the buttons.
- **While a list loads**, a table that does not show it yet (first load, *Supprimés*, another Contrôle view, another inventory) is covered with *Chargement…*. A refresh of the list already shown keeps it readable, with a thin bar at the top. Either way, the actions that change rows wait for the fresh list: editing cells, *Regrouper*, *Supprimer*, *Restaurer*, *Créer* (Comptages), transfers, zones, *Actif* and deleting (Articles), *Annuler la validation*. They say so if clicked.
- **Slow or lost connection:** after 8 s the list says *Connexion lente*; after 60 s, or when the server cannot be reached, it gives up. A covered table then shows *La liste n'a pas pu être chargée* with *Réessayer*; a table that was only being refreshed stays usable, marked *Pas à jour*.
- **À jour · 14:32** next to the row count says when the list was last checked against the server; click it to check again.

## Project layout

```
server/            Fastify app
  index.js         HTTP server, static files, security headers, auto-backup
  db.js            SQLite schema + migrations (append-only list)
  auth.js          PIN / admin password, signed tokens, rate limiting
  csv.js           CSV decoding, parsing, column detection, number parsing
  reports.js       summaries, Excel + CSV export
  routes/counter.js  phone API (login, areas, products, sync)
  routes/admin.js    admin API
  routes/inventory.js  validation of the count, inventory history, undo, inventory export
  routes/map.js    zone map: floors and zone polygons
  routes/transfers.js  stock moved from zone to zone by the admin, its log and cancelling
  zones.js         nested zone names (`A / B / C`): tree, lookup, auto-created parents
public/app/        phone PWA (index.html, app.js, app.css, sw.js)
  fonts/           Atkinson Hyperlegible Next + Mono (SIL OFL, see OFL.txt), also used by the admin
public/admin/      admin UI (Tabulator grids)
  zonemap.js       Plan 3D: canvas 3D view, editor, DXF import dialog
  dxf.js           DXF reader (no dependency)
  demo/            demo DXF (hardware store on 3 levels)
scripts/backup.js  CLI backup
scripts/demo-dxf.js  writes the demo DXF
test/              node --test (npm test)
```

## Security

- **Phones:** a shared access code (scrypt-hashed). Changing it signs out every phone, and their unsent entries are kept until they log in again.
- **Admin:** password from `.env`, kept in an httpOnly, SameSite=Strict cookie (Secure in production).
- **Brute-force protection:** 10 failed attempts per IP lock that IP out for 10 minutes.
- **Hardening:** strict Content-Security-Policy and no third-party requests.
