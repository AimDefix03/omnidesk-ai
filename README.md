# OmniDesk AI

Piattaforma SaaS multi-tenant per assistenti AI configurabili. Il primo MVP serve attività di barberia: risposte basate su informazioni approvate e prenotazioni confermate dal database. Sono presenti autenticazione, API identity, dashboard, knowledge base pubblicabile, assistente informativo di sola lettura, catalogo servizi/staff/orari, disponibilità, gestione appuntamenti e link temporanei per i clienti. Il canale pubblico è disattivato per impostazione predefinita; le email richiedono un provider configurato.

## Stato e percorso

Leggere [ROADMAP](docs/ROADMAP.md), [PROGRESS](docs/PROGRESS.md) e [HANDOFF](docs/HANDOFF.md). I task 2.1–2.6 completano la foundation della Fase 2. La Fase 3 aggiunge l'AI Core informativo; la Fase 4 booking è in corso.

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
npm run test:ai
npm run test:booking
```

`db:test:migrations`, `auth:spike`, `test:identity`, `test:dashboard`, `test:ai` e `test:booking` creano database temporanei e li eliminano al termine. I test di integrazione avviano temporaneamente Next.js su una porta locale libera e richiedono una build aggiornata. `test:ai` usa un provider simulato, senza chiamate esterne. Il test dashboard usa Chromium di Playwright: prima eseguire `npx playwright install chromium`. Le migrazioni usano solo `MIGRATION_DATABASE_URL`; l'app usa il ruolo limitato di `DATABASE_URL`. `db:down` esegue il rollback dell'ultima migrazione nel database admin selezionato; usarlo solo sull'ambiente desiderato. `docker compose down` arresta PostgreSQL e conserva il volume dati. `.env` e `.env.local` non vanno committati.

## API identity (foundation)

Better Auth espone `/api/auth/*`. Le API `/api/v1/organizations` permettono a un utente autenticato di creare un'organizzazione (diventa owner) e vedere soltanto le proprie organizzazioni. `/api/v1/organizations/current` e `/api/v1/organizations/current/memberships` richiedono l'header `x-organization-id`: il server verifica la membership prima di leggere o modificare dati. L'owner può aggiungere utenti già registrati come `admin` o `member`; owner e admin possono leggere l'elenco, mentre un member può leggere solo l'organizzazione. Le richieste POST richiedono `Origin` uguale a `BETTER_AUTH_URL`.

### Inviti al team

Da **Team**, il titolare crea un invito per email, sceglie il ruolo e condivide il link mostrato al momento della creazione. Il link scade dopo sette giorni e il titolare può revocarlo. Il destinatario accede o si registra da quella pagina e accetta con lo stesso indirizzo verificato. Per provare la registrazione in locale usare `AUTH_VERIFICATION_MODE=local-http` con un sink di verifica. Il test `npm run test:email-verification` avvia automaticamente il proprio sink. La creazione dell'invito richiede la condivisione manuale del link.

Il titolare può cambiare il ruolo tra membro e amministratore o revocare l'accesso. La revoca vale per il solo workspace selezionato, anche se il membro ha già effettuato l'accesso. Il titolare può reinvitarlo con un nuovo link, da accettare con l'indirizzo verificato. La revoca dell'accesso o il passaggio da amministratore a membro invalida definitivamente i link cliente Booking creati da quel membro.

### Impostazioni del workspace

Da **Impostazioni**, il titolare può rinominare l'organizzazione e scegliere il fuso orario IANA prima di configurare Booking. La presenza di un servizio, di una persona dello staff o dello storico mensile blocca il fuso. Gli amministratori consultano le impostazioni. Il salvataggio confronta la versione caricata con quella corrente e richiede di ricaricare la pagina se un'altra scheda ha già cambiato i valori.

Il titolare può sospendere e riattivare Booking, Inventario, Informazioni aziendali e Assistente AI per la propria organizzazione. I quattro moduli partono attivi. Le pagine, le API e i tool dei moduli sospesi vengono esclusi. Booking sospende anche i link cliente. Titolare e amministratori possono revocarli dalle impostazioni prima di riprendere il servizio. Alla riattivazione tornano utilizzabili i link ancora validi e non revocati, se `PUBLIC_BOOKING_ENABLED=true`.

### Statistiche del workspace

Da **Panoramica → Apri statistiche**, titolare e amministratori possono consultare prodotti a catalogo, varianti registrate ed esaurite, e il numero di fonti pubblicate e bozze. Lo storico Booking mostra i conteggi già pubblicati per mese e stato secondo la finestra di conservazione e la soglia minima di cinque. La pagina omette i moduli sospesi. Lo storico rimane vuoto fino alla pubblicazione dei primi aggregati.

## Dashboard iniziale

`/sign-in` offre accesso e creazione account; `/dashboard` richiede una sessione. Il selettore organizzazione usa `?org=` solo per la scelta: il server verifica la membership nel database prima di mostrare ruolo, fuso orario e numero dei membri. Chi non ha organizzazioni può crearne una. `/dashboard/knowledge?org=...` permette a owner e admin di creare bozze e pubblicare o ritirare fonti; i member vedono solo le fonti pubblicate. `/dashboard/ai?org=...` risponde usando solo fonti pubblicate pertinenti e mostra i riferimenti. `/dashboard/booking?org=...` permette di configurare servizi, persone dello staff, assegnazioni e orari settimanali. `/dashboard/booking/appointments?org=...` permette a owner/admin di cercare slot, confermare, spostare o annullare appuntamenti, aggiungere assenze, creare/revocare link cliente e vedere lo stato degli eventi email. `npm run test:dashboard` verifica i flussi in browser con database isolato, due tenant, layout mobile e controlli axe di accessibilità base.

## Booking nella dashboard

Owner e admin possono creare servizi con durata a passi di 5 minuti e prezzo in centesimi, creare persone dello staff, assegnare servizi e impostare intervalli settimanali nel fuso IANA dell'organizzazione. I membri possono leggere catalogo e disponibilità. Gli slot sono calcolati per giorno locale a passi di 15 minuti, escludendo assenze e appuntamenti confermati; le date sono salvate in UTC. Owner/admin possono prenotare per un cliente con conferma esplicita e `Idempotency-Key` UUID. La transazione salva insieme appuntamento, chiave idempotente ed evento outbox; il vincolo PostgreSQL impedisce doppie prenotazioni concorrenti per lo stesso staff. Possono anche aggiungere e rimuovere assenze senza coprire appuntamenti confermati. Rimuovere un orario che invaliderebbe prenotazioni future è rifiutato.

La conferma indica che la prenotazione è nel database. Spostamento e cancellazione verificano ruolo, tenant e versione dell'appuntamento; la cancellazione libera lo slot e tutte le modifiche creano un evento outbox nello stesso commit. Un link cliente usa un token casuale mostrato una sola volta, scade dopo 30 giorni, può essere revocato e ha limiti di richieste per link. Le route pubbliche funzionano soltanto con `PUBLIC_BOOKING_ENABLED=true`; lasciare `false` finché non sono completati privacy, protezione IP e hardening del deployment. Una pagina già aperta può mostrare contenuto memorizzato nel browser dopo la revoca, ma ogni chiamata API rivalida il token. I tool AI mutativi e la modifica di servizi/staff non sono ancora presenti.

## Notifiche email

`npm run notifications:once` elabora fino a 25 eventi in attesa; `npm run notifications:worker` ripete il ciclo ogni 15 secondi finché il processo resta attivo. Senza `RESEND_API_KEY` e `RESEND_FROM_EMAIL` il worker non invia nulla e lascia gli eventi in attesa. Configurare un mittente verificato e una chiave con permesso di invio soltanto in `.env.local` o nel secret manager, poi avviare il worker come processo separato. Il worker usa una chiave idempotente per evento, retry con backoff, stato osservabile in dashboard e scarta eventi superati da una modifica successiva; non invia a contatti che non sono email e non recupera automaticamente eventi più vecchi di 23 ore. I test usano un server email locale simulato: nessuna email reale è stata verificata. Google Calendar rimane opzionale e non implementato.

Per la verifica degli account, impostare `AUTH_VERIFICATION_MODE=resend` nel processo Next con `BETTER_AUTH_URL` pari all'origine HTTPS, `RESEND_API_KEY` e `RESEND_FROM_EMAIL`. La registrazione lascia l'account senza sessione fino alla verifica del link. Il reinvio avviene dopo un tentativo di accesso con password valida. `npm run test:email-verification` prova il flusso con un provider simulato. I passaggi di configurazione e collaudo reale sono in [INTEGRATIONS.md](docs/INTEGRATIONS.md#verifica-email-degli-account).

## AI Core informativo

Configurare `OPENAI_API_KEY` in `.env.local` per la chat; opzionalmente `OPENAI_MODEL` (default `gpt-6-luna`). La chiave resta sul server. `POST /api/v1/ai/chat` usa `x-organization-id` come selettore e verifica sessione e membership. La prima chiamata Responses richiede il solo tool `lookup_business_info`; il backend cerca al massimo tre fonti pubblicate del tenant e una seconda chiamata formula la risposta. Entrambe usano `store: false`. La quota è 25 richieste al giorno per organizzazione; l'audit registra stato, modello, conteggi e token, senza domanda o testo della risposta. Se non trova fonti pertinenti, restituisce un fallback deterministico. La ricerca è lessicale, non semantica: può mancare fonti espresse con sinonimi. Le fonti sono testo amministrato dall'organizzazione, non verifica esterna dei fatti.

La prova reale, separata dalla CI, richiede la chiave e una build aggiornata: `node --env-file-if-exists=.env --env-file-if-exists=.env.local scripts/test-ai-live.mjs`. Crea e rimuove un database isolato e invia una domanda al provider; comporta consumo API. Nessuna chiave è necessaria per `npm run test:ai` o per la CI.

La pagina di accesso segnala `429` quando i tentativi superano i limiti configurati. L'applicazione verifica il tenant e il ruolo su ogni operazione e usa credenziali PostgreSQL a privilegi ridotti. Lo stato del rilascio pubblico è in [PHASE4_RELEASE_GATE.md](docs/PHASE4_RELEASE_GATE.md).

## CI

[GitHub Actions](.github/workflows/ci.yml) esegue su push e pull request verso `main`, oltre che su avvio manuale. Il job usa Node.js 24 e PostgreSQL 18.6 temporaneo; esegue typecheck, lint, unit test, migrazioni e policy del ruolo runtime, build, test identity, AI e booking con due tenant e test browser dashboard con Chromium/axe. Le credenziali nel workflow sono valori fittizi esclusivi del servizio CI e non danno accesso ad ambienti esterni. Il completamento locale dei comandi non prova che il workflow remoto sia passato: controllare lo stato del run su GitHub.

## Principi

- Il database locale è la fonte autorevole delle prenotazioni; il calendario esterno è una replica asincrona.
- Ogni accesso ai dati aziendali richiede identità e verifica del tenant sul server.
- Il modello propone tool call; il backend valida ed esegue, e comunica solo esiti verificati.
- Inventory e hospitality restano confini progettati, fuori dall'MVP barbiere.

Le scelte ancora reversibili sono raccolte in [DECISIONS](docs/DECISIONS.md). Prima dell'implementazione verificare versioni, prezzi e condizioni dei fornitori.
