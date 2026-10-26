# OmniDesk AI

Piattaforma SaaS multi-tenant per assistenti AI configurabili. Il primo MVP serve attività di barberia: risposte basate su informazioni approvate e prenotazioni confermate dal database. Sono presenti autenticazione, API identity e dashboard iniziale; le funzionalità di dominio non sono ancora implementate.

## Stato e percorso

Leggere [ROADMAP](docs/ROADMAP.md), [PROGRESS](docs/PROGRESS.md) e [HANDOFF](docs/HANDOFF.md). I task 2.1–2.6 completano la foundation della Fase 2; le funzioni AI e booking appartengono alle milestone successive.

## Sviluppo locale

Richiede Node.js >= 22.12 e npm. Dalla radice del repository:

```sh
npm ci
npm run dev
```

Verifiche di base:

```sh
npm run build
npm run typecheck
npm run lint
npm test
```

La pagina iniziale rimanda alla dashboard. Per usarla, configurare prima PostgreSQL e le variabili d'ambiente come indicato sotto.

## PostgreSQL locale

PostgreSQL 18.6 usa Docker Compose e ascolta solo su `127.0.0.1:55432` (porta modificabile con `OMNIDESK_DB_PORT`). Copiare `.env.example` in `.env`. Impostare una password casuale per `OMNIDESK_DB_PASSWORD` e ripeterla in `MIGRATION_DATABASE_URL`; impostarne una **diversa** per `OMNIDESK_APP_DB_PASSWORD` e `DATABASE_URL`. Impostare `BETTER_AUTH_SECRET` a un valore casuale di almeno 32 caratteri. Aprire l'app all'origine indicata da `BETTER_AUTH_URL` (di default `http://localhost:3000`), poi eseguire:

```sh
docker compose up -d --wait postgres
npm run db:bootstrap
npm run db:up
npm run db:test:migrations
npm run auth:spike
npm run build
npm run test:identity
npm run test:dashboard
```

`db:test:migrations`, `auth:spike`, `test:identity` e `test:dashboard` creano database temporanei e li eliminano al termine. I test identity e dashboard avviano temporaneamente Next.js su una porta locale libera e richiedono una build aggiornata. Il test dashboard usa Chromium di Playwright: prima eseguire `npx playwright install chromium`. Le migrazioni usano solo `MIGRATION_DATABASE_URL`; l'app usa il ruolo limitato di `DATABASE_URL`. `db:down` esegue il rollback dell'ultima migrazione nel database admin selezionato; usarlo solo sull'ambiente desiderato. `docker compose down` arresta PostgreSQL e conserva il volume dati. `.env` non va committato.

## API identity (foundation)

Better Auth espone `/api/auth/*`. Le API `/api/v1/organizations` permettono a un utente autenticato di creare un'organizzazione (diventa owner) e vedere soltanto le proprie organizzazioni. `/api/v1/organizations/current` e `/api/v1/organizations/current/memberships` richiedono l'header `x-organization-id`: il server verifica la membership prima di leggere o modificare dati. L'owner può aggiungere utenti già registrati come `admin` o `member`; owner e admin possono leggere l'elenco, mentre un member può leggere solo l'organizzazione. Le richieste POST richiedono `Origin` uguale a `BETTER_AUTH_URL`.

## Dashboard iniziale

`/sign-in` offre accesso e creazione account; `/dashboard` richiede una sessione. Il selettore organizzazione usa `?org=` solo per la scelta: il server verifica la membership nel database prima di mostrare ruolo, fuso orario e numero dei membri. Chi non ha organizzazioni può crearne una. Sono presenti stati di caricamento, errore e organizzazione non disponibile. I moduli prenotazioni e assistente sono indicati come in preparazione, senza metriche fittizie. `npm run test:dashboard` verifica i flussi in browser con database isolato, due tenant, layout mobile e controlli axe di accessibilità base.

Questa foundation non include ancora inviti, verifica email, una policy applicativa di rate limit o RLS. Better Auth può limitare i tentativi ravvicinati con una risposta `429`; la pagina di accesso la segnala. Il runtime ha grant SQL limitati alle tabelle necessarie, ma il controllo tenant resta nell'applicazione. Non è pronta per essere esposta pubblicamente.

## CI

[GitHub Actions](.github/workflows/ci.yml) esegue su push e pull request verso `main`, oltre che su avvio manuale. Il job usa Node.js 24 e PostgreSQL 18.6 temporaneo; esegue typecheck, lint, unit test, migrazioni e policy del ruolo runtime, build, test identity con due tenant e test browser dashboard con Chromium/axe. Le credenziali nel workflow sono valori fittizi esclusivi del servizio CI e non danno accesso ad ambienti esterni. Il completamento locale dei comandi non prova che il workflow remoto sia passato: controllare lo stato del run su GitHub.

## Principi

- Il database locale è la fonte autorevole delle prenotazioni; il calendario esterno è una replica asincrona.
- Ogni accesso ai dati aziendali richiede identità e verifica del tenant sul server.
- Il modello propone tool call; il backend valida ed esegue, e comunica solo esiti verificati.
- Inventory e hospitality restano confini progettati, fuori dall'MVP barbiere.

Le scelte ancora reversibili sono raccolte in [DECISIONS](docs/DECISIONS.md). Prima dell'implementazione verificare versioni, prezzi e condizioni dei fornitori.
