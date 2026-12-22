# API taskuri HeyAds

Creeaza, citeste si modifica taskurile voastre in HeyAds Task

## Acces

- Baza: `https://34-62-56-73.nip.io/external/v1`
- Antete: `Authorization: Bearer <cheia>` si, la cererile cu corp, `Content-Type: application/json`
- Vedeti si modificati doar taskurile create cu cheia voastra

## Creare task

`POST /tasks`, corp JSON de maxim 16 KB

```bash
curl -X POST https://34-62-56-73.nip.io/external/v1/tasks \
  -H "Authorization: Bearer $HEYADS_TASK_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Banner nou pentru campania de iarna",
    "external_id": "W-2580",
    "description": "Format 1080x1080.",
    "links": ["https://example.com/brief.pdf"],
    "deadline": "2027-01-15",
    "priority": "High",
    "shop": "Grandia",
    "task_type": "Landing Page",
    "subtasks": [
      {"text": "Set 4 covorase de baie", "shop": "Grandia", "sku": ["HA-0097", "HA-1177"], "cpa_max": 45, "target": 20, "target_unit": "bucati pe zi"},
      "Varianta albastra"
    ]
  }'
```

Raspuns:

```json
{"id": "extc53409582ce54714bddd", "status": "accepted"}
```

| Camp | Obligatoriu | Reguli |
|---|---|---|
| `title` | da | text, 1-200 caractere, un singur rand |
| `external_id` | nu | codul vostru (de exemplu `W-2580`): 1-64 caractere, litere, cifre si `. _ : -` |
| `description` | nu | text, maxim 5.000 caractere |
| `links` | nu | lista de maxim 10 adrese `http://` sau `https://` |
| `deadline` | nu | `AAAA-LL-ZZ`; implicit ziua curenta |
| `priority` | nu | `Low`, `Normal`, `High`, `Urgent`; implicit `Normal` |
| `shop` | nu | o valoare din `GET /options` |
| `task_type` | nu | o valoare din `GET /options` |
| `subtasks` | nu | lista de maxim 50 de puncte; un punct este un text de 1-200 caractere pe un singur rand sau un obiect cu campurile de mai jos |

Fisierele se trimit ca adrese in `links`.

Campurile unui punct din `subtasks`:

| Camp | Obligatoriu | Reguli |
|---|---|---|
| `text` | da | text, 1-200 caractere, un singur rand |
| `shop` | nu | magazinul punctului, o valoare din `GET /options` |
| `sku` | nu | un cod sau o lista de maxim 20 de coduri, fiecare de 1-64 caractere |
| `cpa_max` | nu | costul maxim pe comanda, in lei; numar peste 0 |
| `target` | nu | obiectivul punctului; numar peste 0 |
| `target_unit` | nu | unitatea obiectivului, de exemplu `bucati pe zi`; 1-40 caractere, impreuna cu `target` |

Echipa vede fiecare punct pe task cu valorile lui, de exemplu `Set 4 covorase de baie [Grandia | SKU HA-0097, HA-1177 | CPA max 45 lei | obiectiv 20 bucati pe zi]`, si il bifeaza cand este facut. Un task cu produse din mai multe magazine are cate un punct pentru fiecare produs, cu magazinul lui.

Retrimiterea aceluiasi `external_id` intoarce taskul creat prima data, cu `"status": "duplicate"` si cod `200`. Nu se creeaza un task nou.

## Mai multe taskuri intr-o cerere

`POST /tasks/batch`, corp `{"tasks": [...]}` cu 1-50 de taskuri, maxim 256 KB. Fiecare task are campurile de mai sus.

```bash
curl -X POST https://34-62-56-73.nip.io/external/v1/tasks/batch \
  -H "Authorization: Bearer $HEYADS_TASK_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "tasks": [
      {"title": "Banner 1080x1080", "external_id": "W-2581", "deadline": "2027-01-15"},
      {"title": "Banner 1080x1920", "external_id": "W-2582", "priority": "High"}
    ]
  }'
```

Raspuns, cu `ids` in ordinea trimisa:

```json
{"ids": ["extc53409582ce54714bddd", "ext7a1f0c2e9b3d4e5f8a61"], "duplicates": 0, "status": "accepted"}
```

Se creeaza toate taskurile sau niciunul. Daca un task are o greseala, raspunsul `422` arata pozitia lui, de exemplu `tasks[1].title`. Taskurile cu un `external_id` deja trimis nu se creeaza din nou; `duplicates` arata cate au fost.

## Valori permise

`GET /options` intoarce magazinele si tipurile de task pe care le puteti folosi:

```json
{"shops": ["Grandia"], "task_types": ["Landing Page"], "priorities": ["Low", "Normal", "High", "Urgent"], "statuses": ["To Do", "In Progress", "Asteapta Arona", "Review", "Done", "Anulat"]}
```

## Citire

Un task, dupa `id` sau dupa `external_id`: `GET /tasks/W-2580`

```json
{
  "id": "extc53409582ce54714bddd",
  "external_id": "W-2580",
  "title": "Arona tasks: [W-2580] Banner nou pentru campania de iarna",
  "status": "Done",
  "assignee": "Mara",
  "deadline": "2027-01-15",
  "priority": "High",
  "shop": "Grandia",
  "task_type": "Landing Page",
  "links": ["https://example.com/brief.pdf", "https://example.com/livrare.zip"],
  "comments": [{"author": "Arona", "text": "Va rog varianta rosie", "at": "2026-12-11T09:00:00.000Z"}],
  "delivered_links": ["https://example.com/livrare.zip"],
  "subtasks": [
    {"id": "smxsrs5zw0", "text": "Set 4 covorase de baie", "done": true, "shop": "Grandia", "sku": ["HA-0097", "HA-1177"], "cpa_max": 45, "target": 20, "target_unit": "bucati pe zi"},
    {"id": "smxsrs5zw1", "text": "Varianta albastra", "done": false, "shop": null, "sku": [], "cpa_max": null, "target": null, "target_unit": null}
  ],
  "approved": false,
  "cancelled": false,
  "deleted": false,
  "created_at": "2026-12-10T10:00:00.000Z",
  "updated_at": "2026-12-12T15:00:00.000Z",
  "picked_up_at": "2026-12-11T08:00:00.000Z",
  "finished_at": "2026-12-12T15:00:00.000Z"
}
```

- `links` contine linkurile trimise de voi si pe cele adaugate de echipa
- `delivered_links` contine doar linkurile adaugate de echipa: creativele si rapoartele livrate
- `subtasks` arata punctele taskului in ordine, cu valorile trimise de voi; `shop`, `cpa_max`, `target` si `target_unit` sunt `null`, iar `sku` este `[]`, acolo unde nu le-ati trimis
- `id` este codul punctului, folosit la bifarea lui prin API
- `done` este `true` dupa ce punctul a fost bifat, de echipa sau de voi. Dupa fiecare bifare taskul apare in `GET /tasks?updated_since=...`
- Statusul `Asteapta Arona` inseamna ca echipa are nevoie de un raspuns de la voi ca sa continue; raspundeti cu un comentariu pe task
- Statusul `Anulat` inseamna ca taskul nu se mai lucreaza; `cancelled` este `true`
- `picked_up_at` este momentul in care taskul a fost preluat, `finished_at` momentul in care a ajuns `Done`
- Imediat dupa creare raspunsul poate fi `202` cu `{"status": "pending"}`; reincercati dupa cateva secunde

Lista taskurilor: `GET /tasks`, de la cea mai veche modificare la cea mai noua

| Parametru | Reguli |
|---|---|
| `status` | `To Do`, `In Progress`, `Asteapta Arona`, `Review`, `Done` sau `Anulat` |
| `updated_since` | data sau data si ora, de exemplu `2026-12-01T00:00:00Z` |
| `limit` | 1-100; implicit 50 |
| `cursor` | valoarea `next_cursor` din raspunsul anterior |

```json
{"tasks": [...], "next_cursor": "20261212150000123456_extc53409582ce54714bddd"}
```

Cand `next_cursor` este `null`, ati primit tot.

`status` si `updated_since` se folosesc si impreuna: `GET /tasks?status=Done&updated_since=2026-12-01T00:00:00Z` intoarce taskurile `Done` modificate de la acea data.

## Modificare

Raspund `202` cu `{"id": "...", "change_id": 7, "status": "accepted"}`; modificarea apare in platforma in cateva secunde. Editarea continutului (`title`, `description`, `links`, `shop`, `task_type`, `subtasks`), schimbarea de status si bifarea unui punct raspund dupa ce sunt facute: `200` cu `"status": "applied"`.

| Cerere | Corp | Efect |
|---|---|---|
| `PATCH /tasks/W-2580` | unul sau mai multe campuri din tabelul de mai jos | modifica taskul |
| `POST /tasks/W-2580/comments` | `{"text": "..."}`, maxim 2.000 caractere | adauga un comentariu |
| `POST /tasks/W-2580/cancel` | `{"reason": "..."}`, optional, maxim 500 caractere | muta taskul in statusul `Anulat` |
| `POST /tasks/W-2580/approve` | `{"comment": "..."}`, optional | marcheaza livrarea ca aprobata |
| `POST /tasks/W-2580/status` | `{"status": "Done", "comment": "..."}`; `comment` optional, maxim 2.000 caractere | muta taskul in statusul `Done` |
| `POST /tasks/W-2580/status` | `{"status": "In Progress", "comment": "..."}`; `comment` obligatoriu, maxim 2.000 caractere | redeschide un task `Done` |
| `POST /tasks/W-2580/subtasks/smxsrs5zw0/done` | fara corp | bifeaza punctul cu acel `id` |

Campuri pentru `PATCH`; trimiteti doar ce se schimba, restul raman neatinse:

| Camp | Cand | Reguli |
|---|---|---|
| `title`, `description`, `links`, `shop`, `task_type`, `subtasks` | cat timp taskul este in `To Do` | aceleasi ca la creare; `links` inlocuieste linkurile trimise de voi, `subtasks` inlocuieste toata lista de puncte |
| `deadline`, `priority` | in orice status | aceleasi ca la creare |

```bash
curl -X PATCH https://34-62-56-73.nip.io/external/v1/tasks/W-2580 \
  -H "Authorization: Bearer $HEYADS_TASK_KEY" -H "Content-Type: application/json" \
  -d '{"title": "Banner campanie - varianta noua", "description": "Text actualizat"}'
```

- Editarea raspunde in 1-3 secunde cu rezultatul final: `200` cu `{"id": "...", "change_id": 7, "status": "applied"}` inseamna ca taskul este modificat
- Dupa ce taskul a fost preluat, editarea raspunde `409` cu `{"error": "task_not_editable", "status": "In Progress"}` si taskul ramane neschimbat; indicatiile suplimentare se trimit cu `POST /tasks/W-2580/comments`
- Un raspuns `202` la editare inseamna ca modificarea este inca in lucru; cititi taskul dupa cateva secunde
- Titlul pastreaza prefixul si referinta dvs.: trimiteti doar textul titlului
- Echipa vede pe task o nota cu ce campuri s-au modificat
- La `subtasks`, un punct al carui text si magazin raman la fel isi pastreaza `id`-ul si bifa; lista goala `[]` sterge punctele
- La `links`, linkurile adaugate de echipa raman pe task si in `delivered_links`
- Anularea schimba statusul in `Anulat`, deci primiti si notificarea de status; la citire `cancelled` este `true`
- Anularea sterge o aprobare data anterior
- Un task `Done` se anuleaza doar din platforma: `cancel` raspunde `409` cu `{"error": "task_done"}`
- Pe un task anulat, `approve`, `status` si bifarea unui punct raspund `409` cu `{"error": "task_cancelled"}`
- Aprobarea se vede la citire in `approved`
- Inchiderea ca `Done` se face din `To Do`, `In Progress`, `Asteapta Arona` sau `Review` si raspunde in 1-3 secunde cu `200` si `"status": "applied"`; primiti si notificarea de status
- Echipa vede pe task ca a fost inchis de dvs., impreuna cu textul din `comment`
- Pe un task deja `Done`, inchiderea raspunde tot `200` si taskul ramane cum era
- Redeschiderea muta un task `Done` in `In Progress` si raspunde in 1-3 secunde cu `200` si `"status": "applied"`; primiti si notificarea de status
- Dupa redeschidere `finished_at` devine `null`, iar o aprobare data anterior se sterge
- Echipa vede pe task ca a fost redeschis de dvs., impreuna cu motivul din `comment`
- Pe un task care nu este `Done`, redeschiderea raspunde `409` cu `{"error": "task_not_done", "status": "Review"}`; pe un task deja `In Progress` raspunde `200` si taskul ramane cum era
- Bifarea unui punct se face in orice status in afara de `Anulat`, cu `id`-ul punctului din `subtasks`, si raspunde in 1-3 secunde cu `200` si `"status": "applied"`
- Pe un punct deja bifat, bifarea raspunde tot `200`; pentru un `id` care nu este pe task raspunde `404`
- Bifarea lasa `updated_at` neschimbat; taskul apare in `GET /tasks?updated_since=...`

## Notificari (webhook)

`POST` cu JSON catre adresa voastra `https://`, la fiecare schimbare de status. Cheia live si cheia de test.

```json
{
  "event": "task.status_changed",
  "event_id": 12,
  "id": "extc53409582ce54714bddd",
  "external_id": "W-2580",
  "status": "Done",
  "previous_status": "In Progress",
  "at": "2026-12-12T15:00:00.000Z",
  "task": {
    "id": "extc53409582ce54714bddd",
    "external_id": "W-2580",
    "title": "Arona tasks: [W-2580] Banner nou pentru campania de iarna",
    "status": "Done",
    "assignee": "Mara",
    "deadline": "2027-01-15",
    "priority": "High",
    "shop": "Grandia",
    "task_type": "Landing Page",
    "links": ["https://example.com/brief.pdf", "https://example.com/livrare.zip"],
    "comments": [{"author": "Arona", "text": "Va rog varianta rosie", "at": "2026-12-11T09:00:00.000Z"}],
    "delivered_links": ["https://example.com/livrare.zip"],
    "subtasks": [
      {"id": "smxsrs5zw0", "text": "Set 4 covorase de baie", "done": true, "shop": "Grandia", "sku": ["HA-0097", "HA-1177"], "cpa_max": 45, "target": 20, "target_unit": "bucati pe zi"},
      {"id": "smxsrs5zw1", "text": "Varianta albastra", "done": false, "shop": null, "sku": [], "cpa_max": null, "target": null, "target_unit": null}
    ],
    "approved": false,
    "cancelled": false,
    "deleted": false,
    "created_at": "2026-12-10T10:00:00.000Z",
    "updated_at": "2026-12-12T15:00:00.000Z",
    "picked_up_at": "2026-12-11T08:00:00.000Z",
    "finished_at": "2026-12-12T15:00:00.000Z"
  }
}
```

- `event_id`: unic per notificare, acelasi la reincercari
- `external_id`: codul vostru sau `null`
- `at`: momentul schimbarii de status
- `task`: taskul in formatul de la `GET /tasks/W-2580`, la momentul trimiterii

Notificarea pentru puncte se porneste la cerere:

1. Receptorul vostru citeste campul `event` si trateaza separat `task.status_changed` si `task.subtask_changed`
2. Ne scrieti ca este pregatit
3. O pornim si primiti la aceeasi adresa o notificare la fiecare punct bifat sau debifat:

```json
{
  "event": "task.subtask_changed",
  "event_id": 13,
  "id": "extc53409582ce54714bddd",
  "external_id": "W-2580",
  "status": "In Progress",
  "at": "2026-12-11T14:00:00.000Z",
  "subtask": {"id": "smxsrs5zw0", "text": "Set 4 covorase de baie", "done": true, "shop": "Grandia", "sku": ["HA-0097", "HA-1177"], "cpa_max": 45, "target": 20, "target_unit": "bucati pe zi"},
  "task": {"id": "extc53409582ce54714bddd", "external_id": "W-2580", "status": "In Progress", "subtasks": [], "...": "..."}
}
```

- `status`: statusul taskului in acel moment
- `subtask`: punctul, dupa schimbare; `done` arata daca a fost bifat sau debifat
- `task`: taskul intreg, ca la notificarea de status

Antete:

- `X-HeyAds-Timestamp`: ora trimiterii, secunde Unix
- `X-HeyAds-Signature`: `sha256=` + HMAC-SHA256 (hex) cu secretul, peste `<timestamp>.<corp>`, cu corpul exact cum a fost primit

```python
import hashlib, hmac, time

def este_valid(secret: str, timestamp: str, semnatura: str, corp: bytes) -> bool:
    asteptat = "sha256=" + hmac.new(secret.encode(), timestamp.encode() + b"." + corp, hashlib.sha256).hexdigest()
    return hmac.compare_digest(asteptat, semnatura) and abs(time.time() - int(timestamp)) <= 300
```

- Timestamp acceptat: ultimele 5 minute
- Raspuns asteptat: `2xx` in 5 secunde
- Reincercari: 7 in 24 de ore (1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h), cu timestamp si semnatura noi

## In platforma

- Titlul primeste prefixul `Arona tasks: ` si codul vostru, de exemplu `Arona tasks: [W-2580] Banner nou`
- Eticheta: `arona-tasks`
- Status initial: `To Do`

## Testare

Folositi cheia de test, pe aceleasi adrese. Taskurile ajung intr-un cont de proba, cu prefixul `TEST Arona: ` si eticheta `arona-test`. Limitele sunt aceleasi.

## Raspunsuri

| Cod | Inseamna | Ce faceti |
|---|---|---|
| `200` | citire reusita sau `external_id` deja trimis | folositi raspunsul |
| `201` | task primit | pastrati `id` |
| `202` | modificare primita sau task in curs de creare | reincercati citirea dupa cateva secunde |
| `400` | JSON invalid | corectati corpul |
| `401` | cheie gresita | verificati `Authorization` |
| `404` | taskul sau punctul nu exista la cheia voastra | verificati `id` sau `external_id` |
| `409` `task_change_limit` | taskul a ajuns la 500 de modificari | scrieti-ne pentru acest task |
| `409` `task_not_editable` | editare pe un task care nu mai este in `To Do` | trimiteti un comentariu |
| `409` `task_not_done` | redeschidere pe un task care nu este `Done` | trimiteti un comentariu |
| `409` `change_rejected` | editare, schimbare de status sau bifare pe un task sters din platforma | scrieti-ne |
| `409` `task_cancelled` | aprobare, schimbare de status sau bifare pe un task anulat | scrieti-ne sa il redeschidem |
| `409` `task_done` | anulare pe un task `Done` | scrieti-ne |
| `413` | corp peste 16 KB (256 KB la batch) | scurtati cererea |
| `415` | `Content-Type` gresit | folositi `application/json` |
| `422` | camp gresit | vedeti lista `fields` din raspuns |
| `429` | limita atinsa | asteptati secundele din `Retry-After` |
| `503` | problema temporara | reincercati mai tarziu |

## Limite

- 500 taskuri noi in 24 de ore
- 1.000 modificari in 24 de ore; fiecare bifare si fiecare schimbare de status este o modificare
- 500 modificari pe un task
- 60 cereri pe minut pe adresa IP
- 50 taskuri intr-o cerere batch
