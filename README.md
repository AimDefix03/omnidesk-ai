# OmniDesk AI

Piattaforma SaaS multi-tenant per assistenti AI configurabili. Il primo MVP serve attività di barberia: risposte basate su informazioni approvate e prenotazioni confermate dal database. È presente la foundation Next.js del task 2.1; le funzionalità di dominio non sono ancora implementate.

## Stato e percorso

Leggere [ROADMAP](docs/ROADMAP.md), [PROGRESS](docs/PROGRESS.md) e [HANDOFF](docs/HANDOFF.md). La Fase 2 è iniziata con il solo task 2.1. Non sono necessari account o credenziali per avviare lo scheletro applicativo.

## Sviluppo locale

Richiede Node.js >= 22.12 e npm. Dalla radice del repository:

```sh
npm ci
npm run dev
```

Verifiche del task 2.1:

```sh
npm run build
npm run typecheck
npm run lint
npm test
```

La pagina iniziale indica soltanto lo stato della foundation. Le funzionalità di autenticazione e dominio saranno implementate nei task successivi della roadmap.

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
```

`db:test:migrations`, `auth:spike` e `test:identity` creano database temporanei e li eliminano al termine. Il test identity avvia temporaneamente Next.js su una porta locale libera e richiede una build aggiornata. Le migrazioni usano solo `MIGRATION_DATABASE_URL`; l'app usa il ruolo limitato di `DATABASE_URL`. `db:down` esegue il rollback dell'ultima migrazione nel database admin selezionato; usarlo solo sull'ambiente desiderato. `docker compose down` arresta PostgreSQL e conserva il volume dati. `.env` non va committato.

## API identity (foundation)

Better Auth espone `/api/auth/*`. Le API `/api/v1/organizations` permettono a un utente autenticato di creare un'organizzazione (diventa owner) e vedere soltanto le proprie organizzazioni. `/api/v1/organizations/current` e `/api/v1/organizations/current/memberships` richiedono l'header `x-organization-id`: il server verifica la membership prima di leggere o modificare dati. L'owner può aggiungere utenti già registrati come `admin` o `member`; owner e admin possono leggere l'elenco, mentre un member può leggere solo l'organizzazione. Le richieste POST richiedono `Origin` uguale a `BETTER_AUTH_URL`.

Questa foundation non include ancora inviti, verifica email, rate limit, dashboard o RLS. Il runtime ha grant SQL limitati alle tabelle necessarie, ma il controllo tenant resta nell'applicazione. Non è pronta per essere esposta pubblicamente.

## Principi

- Il database locale è la fonte autorevole delle prenotazioni; il calendario esterno è una replica asincrona.
- Ogni accesso ai dati aziendali richiede identità e verifica del tenant sul server.
- Il modello propone tool call; il backend valida ed esegue, e comunica solo esiti verificati.
- Inventory e hospitality restano confini progettati, fuori dall'MVP barbiere.

Le scelte ancora reversibili sono raccolte in [DECISIONS](docs/DECISIONS.md). Prima dell'implementazione verificare versioni, prezzi e condizioni dei fornitori.
