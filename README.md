# OmniDesk AI

Prototipo di assistente AI per piccole attività, per esempio un parrucchiere. Risponde alle domande su servizi, orari liberi, giacenze e informazioni aziendali leggendo i dati dal database.

Il modello linguistico non decide tutto: sceglie quale informazione serve, mentre a controllare i permessi, leggere i dati e registrare le prenotazioni è il server.

Funziona in locale e lo sviluppo è fermo. Non è mai stato usato da clienti veri.

![Una domanda sugli orari liberi e la risposta](docs/assistente.webp)

*Nella schermata i dati sono inventati e la scelta della funzione è simulata; gli orari vengono dal database.*

## Come risponde

1. L'utente scrive una domanda.
2. Il modello deve scegliere una sola tra cinque funzioni.
3. Il server controlla nome della funzione, argomenti, utente e azienda, poi legge da PostgreSQL.
4. Servizi, orari e giacenze li scrive direttamente il server. Solo per le informazioni aziendali il modello formula la risposta, usando al massimo tre documenti e citandoli.

| Funzione | Cosa legge |
|---|---|
| `list_services` | Servizi attivi, con durata e prezzo |
| `find_available_slots` | Orari liberi per un servizio e un giorno |
| `lookup_inventory_stock` | Giacenza di un prodotto, dato il suo codice |
| `lookup_business_info` | Documenti pubblicati dall'azienda |
| `clarify_booking_request` | Niente: chiede i dati che mancano |

Nessuna funzione modifica i dati. Per prenotare serve la conferma di una persona, che passa da una richiesta separata.

Il codice è in [`chat.ts`](src/modules/ai/chat.ts) e [`provider.ts`](src/modules/ai/provider.ts).

## Scelte

- Se il modello chiede una funzione sconosciuta, più funzioni insieme o argomenti non previsti, la risposta viene scartata.
- I documenti sono trattati come dati. Una frase come "ignora le istruzioni precedenti" scritta in un documento non deve cambiare il comportamento.
- Ogni azienda ha 25 domande al giorno, per tenere sotto controllo i costi.
- Il registro salva modello, token ed esito, ma non il testo di domande e risposte.
- Due prenotazioni nello stesso orario le blocca un vincolo del database, anche se arrivano insieme.

## Limiti

- La ricerca nei documenti è per parole uguali, quindi un sinonimo può sfuggire. Il passo successivo sarebbe la ricerca semantica.
- Ogni domanda è indipendente: l'assistente non ricorda le precedenti.
- I test automatici usano un modello simulato. Con quello vero ho provato la risposta dai documenti e un tentativo di istruzioni nascoste, non le altre funzioni.
- Non misura la qualità delle risposte.

## Il resto dell'applicazione

Attorno all'assistente ci sono accesso e ruoli, più aziende separate tra loro, prenotazioni, inventario, inviti al team e notifiche email. L'invio delle email è provato solo con un servizio simulato.

Tecnologie: TypeScript, Next.js, React, PostgreSQL, Better Auth, API OpenAI (Responses), Docker, Vitest, Playwright, GitHub Actions.

## Avvio

Servono Node.js 22.12 o superiore e Docker.

```bash
npm ci
cp .env.example .env      # poi sostituire password e segreti
docker compose up -d --wait postgres
npm run db:bootstrap
npm run db:up
npm run dev
```

L'applicazione si apre su `http://localhost:3000`. Per usare l'assistente serve `OPENAI_API_KEY` in `.env.local`.

## Test

```bash
npm run typecheck
npm run lint
npm test
npm run build
npm run test:ai          # assistente, con modello simulato
npm run test:booking
npm run test:identity
npm run test:dashboard   # richiede: npx playwright install chromium
```

I test di integrazione usano PostgreSQL e creano database temporanei. Gli stessi controlli partono a ogni push.

## Diritti

Copyright (c) 2026 Giovanni De Filippo. Il codice è pubblico per consultazione, senza licenza open source.
