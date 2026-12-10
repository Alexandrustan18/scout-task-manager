# API creare taskuri

Creeaza taskuri in HeyAds Task. Taskul apare la echipa in cateva secunde.

## Cerere

- Adresa: `POST https://34-62-56-73.nip.io/external/v1/tasks`
- Antete: `Authorization: Bearer <cheia>` si `Content-Type: application/json`
- Corp: JSON, maxim 16 KB

```bash
curl -X POST https://34-62-56-73.nip.io/external/v1/tasks \
  -H "Authorization: Bearer $HEYADS_TASK_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Banner nou pentru campania de iarna",
    "description": "Format 1080x1080.",
    "links": ["https://example.com/brief.pdf"],
    "deadline": "2027-01-15",
    "priority": "High"
  }'
```

Raspuns:

```json
{"id": "extc53409582ce54714bddd", "status": "accepted"}
```

`id` este generat automat de server.

## Campuri

| Camp | Obligatoriu | Reguli |
|---|---|---|
| `title` | da | text, 1-200 caractere, un singur rand |
| `description` | nu | text, maxim 5.000 caractere |
| `links` | nu | lista de maxim 10 adrese `http://` sau `https://` |
| `deadline` | nu | `AAAA-LL-ZZ`; implicit ziua curenta |
| `priority` | nu | `Low`, `Normal`, `High`, `Urgent`; implicit `Normal` |

Fisierele se trimit ca adrese in `links`.

## In platforma

- Titlul primeste prefixul `Arona tasks: `
- Eticheta: `arona-tasks`
- Status initial: `To Do`

## Raspunsuri

| Cod | Inseamna | Ce faceti |
|---|---|---|
| `201` | task primit | pastrati `id` |
| `400` | JSON invalid | corectati corpul |
| `401` | cheie gresita | verificati `Authorization` |
| `413` | corp peste 16 KB | scurtati cererea |
| `415` | `Content-Type` gresit | folositi `application/json` |
| `422` | camp gresit | vedeti lista `fields` din raspuns |
| `429` | limita atinsa | asteptati secundele din `Retry-After` |
| `503` | problema temporara | reincercati mai tarziu |

## Limite

- 20 taskuri pe minut
- 300 taskuri in 24 de ore
- 60 cereri pe minut pe adresa IP
