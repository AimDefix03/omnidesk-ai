# Conservazione dei dati di prenotazione

Procedura provata solo su database temporanei.

## Anteprima con credenziali dedicate

`ops/retention-preview-role.sql` crea il ruolo di gruppo `omnidesk_retention_preview` con `NOLOGIN` e sola lettura delle colonne necessarie di organizzazioni, prenotazioni e outbox. Non legge nome/contatto cliente, token, account, idempotenza o staging. Non può modificare dati. L'installazione va eseguita da un amministratore sul database scelto dopo le migrazioni; il file non gestisce password e fallisce se il ruolo esiste già, per evitare di alterare alla cieca un ruolo esistente.

L'amministratore deve creare un login separato senza privilegi elevati, attribuirgli soltanto questo gruppo e CONNECT sul DB scelto, quindi conservare la relativa URL in un file ambiente privato o secret manager. Non riutilizzare il login dell'app né quello delle migrazioni. Controllare i privilegi effettivi e le appartenenze del login; il comando respinge ruoli con superuser, creazione database o creazione ruoli.

```sh
RETENTION_ORGANIZATION_ID=<uuid-del-tenant> npm run retention:maintenance-preview
```

`RETENTION_DATABASE_URL` deve essere già presente nell'ambiente. Il comando non carica automaticamente `.env` e non usa `DATABASE_URL` o `MIGRATION_DATABASE_URL`. Esegue una transazione read-only e stampa data della lettura e conteggi di candidati, bloccati e senza notifiche pendenti. Non stampa tenant, ID di appuntamenti, contatti o URL. Una UUID sconosciuta fallisce; un tenant senza candidati restituisce zero. Le credenziali sono destinate all'operatore autorizzato a selezionare il tenant, non al browser o all'LLM. Il ruolo non ha RLS e può leggere le colonne concesse di tutti i tenant: va custodito e attribuito soltanto agli operatori incaricati.

Argomenti, incluso `--execute`, configurazione mancante, credenziali elevate, errori DB e tenant non trovato danno uscita 78. Il messaggio CLI è generico per evitare di stampare credenziali o dettagli della connessione. L'anteprima fornisce il conteggio da verificare prima della conferma di manutenzione.

## Comando di manutenzione

L'installazione è manuale e avviene dopo le migrazioni. Un amministratore crea due ruoli di gruppo `NOLOGIN` con privilegi standard, `omnidesk_retention_owner` e `omnidesk_retention_execute`, quindi esegue `ops/install-booking-retention.sql` nel database scelto. Il proprietario senza login riceve i permessi sulle colonne e tabelle necessarie. L'operatore usa un login dedicato con il solo gruppo `omnidesk_retention_execute`, che concede l'invocazione della funzione. Mantenere le credenziali separate da app, anteprima e migrazioni.

Nella finestra approvata, l'amministratore registra il login e il tenant autorizzati nella tabella privata. In `psql`, impostare le variabili `maintenance_login` e `organization_id` prima della query.

```sql
INSERT INTO retention.authorized_login (role_oid, role_name, organization_id)
SELECT oid, rolname, :'organization_id'::uuid
FROM pg_catalog.pg_roles WHERE rolname = :'maintenance_login';
```

Caricare `RETENTION_EXECUTE_DATABASE_URL` dal gestore dei segreti e impostare `RETENTION_ORGANIZATION_ID` al tenant verificato. Confermare lo stesso UUID e il valore `withoutPendingNotificationCount` dell'anteprima.

```sh
npm run retention:maintenance-apply -- --execute "$RETENTION_ORGANIZATION_ID" "$CONTEGGIO_VERIFICATO"
```

PostgreSQL controlla la coppia login e tenant e ricalcola il conteggio sotto lock prima di scrivere. Se il numero è cambiato, rifare l'anteprima. Un numero identico non garantisce che le singole righe coincidano, per questo il confronto avviene a scritture e worker sospesi. Il comando rimuove in una transazione prenotazioni scadute e relativi eventi terminali e chiavi idempotenti, aggiorna lo storico e fa scadere i conteggi oltre 12 mesi. Anche con zero prenotazioni da rimuovere può finalizzare o far scadere conteggi esistenti. Restituisce solo il numero di prenotazioni rimosse o bloccate. Gli errori di configurazione escono con 78, i fallimenti DB con 1. Dopo una perdita della connessione durante la scrittura, verificare l'esito prima di ripetere il comando.

Alla chiusura della finestra rimuovere l'autorizzazione del login per quel tenant e revocare le credenziali temporanee. Dopo un restore, ricontrollare proprietario della funzione, grant e registrazioni dei login prima di aprire l'accesso. Le registrazioni contengono OID PostgreSQL, che possono cambiare su un altro cluster. Ricrearle solo per gli operatori autorizzati.

## Finestra di manutenzione e ripristino

1. Prima dell'attivazione ottenere la validazione di finalità, ruoli, informativa e trattamento dei provider; registrare tenant e autorizzazione della pulizia retroattiva. Definire login operativo e destinazione dei backup sul sistema scelto.
2. Mettere l'applicazione in manutenzione e fermare l'ingresso e i processi che scrivono booking. Sospendere gli scheduler e fermare tutti i worker, comprese le repliche esterne. Sul futuro host systemd, usare `systemctl stop omnidesk-notifications.service` e attendere il risultato. Il worker completa l'operazione già in corso, esce dall'attesa se è inattivo e chiude le connessioni PostgreSQL. Verificare l'esito del servizio con `systemctl show -p ActiveState -p Result -p ExecMainStatus omnidesk-notifications.service` e cercare `Notification worker stopped` nel journal della stessa esecuzione. Un timeout, un arresto forzato o un invio di esito incerto richiedono una verifica prima di proseguire.
3. Verificare la conclusione delle attività del provider e l'assenza delle connessioni dei worker. Le connessioni di questo processo figurano con `application_name = 'omnidesk-notifications'` in `pg_stat_activity`. Gestire gli eventi pendenti con il flusso di invio prima dell'arresto definitivo. Il comando di conservazione lascia intatte le prenotazioni con eventi `pending` o `processing`.
4. Eseguire e verificare il backup, poi l'anteprima per ogni tenant autorizzato. Confrontare i conteggi con quelli attesi.
5. Eseguire il comando nella stessa finestra verificata. Controllare esito transazionale, conteggi, storico e isolamento dei tenant prima della ripresa. In caso di errore o esito incerto verificare lo stato del database e degli invii precedenti prima di riprovare.
6. Per un restore, tenere il DB ripristinato isolato da traffico e provider, riallineare le rimozioni successive al backup e verificare i conteggi prima della riapertura. La prova `test:booking-retention` dimostra il riallineamento con dati sintetici, non sostituisce il piano delle richieste individuali di cancellazione.
7. Riprendere un solo scheduler, il worker e infine il traffico. Verificare salute del servizio, eventi recenti e assenza di invii storici. Registrare esito e data senza PII o credenziali nei log.

`test:booking-retention` installa i template con nomi di ruolo casuali e un login temporaneo. Verifica conteggi, dinieghi SQL e tenant, rollback dopo una cancellazione, concorrenza e riallineamento dopo ripristino. Al termine rimuove database e ruoli di test.
