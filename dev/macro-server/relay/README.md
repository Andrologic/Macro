# Relais de recette local

Ce relais jetable sert à tester le contrat `macro-server-1` sans Macro Connect.
**Il ne valide pas le service réel.** Il applique les routes proposées dans
[`connect.md`](../../../docs/macro-server/connect.md) et les règles du
[contrat F3](../../../contracts/macro-pilot/v2/macro-server/contract.md).

- Il écoute sur `127.0.0.1`, en TLS, sur un port libre. L'adresse n'est pas réglable.
- Le certificat, les clés et l'état restent en mémoire et disparaissent avec `stop()`.
- Il ne journalise rien et ne contacte aucun service.

## Tests

Depuis la racine du dépôt, avec Bun 1.3.14 et `openssl` :

```bash
bun install --frozen-lockfile
bun test ./dev/macro-server/relay/relay.test.ts
bun test ./dev/macro-server/relay/desktop.test.tsx
```

Le second fichier parcourt Desktop avec [`space.ts`](space.ts), un double de
l’instance, et [`hpke.ts`](hpke.ts), réservé aux tests. La documentation de Desktop
[distingue le réel du simulé](../../../docs/macro-server/desktop-session.md#vérification).

Chaque test démarre puis arrête son relais. Aucun serveur ne reste actif.

Le [test croisé sous Linux](../../../docs/macro-server/connect.md#vérification)
démarre `association.ts` comme processus enfant. Il vérifie l’offre, la session
HTTPS et les lectures scellées des droits et des capacités jusqu’à l’état en
ligne de `ServerAssociation`. Il vérifie ensuite la publication d’une archive
et la récupération du reçu après perte de la réponse de confirmation.
Les clients Architect et Operate rouvrent une base SQLite temporaire entre les accès
aux réglages. Le processus enfant supprime cette base à la fin de l’essai.
Operate lit le mandat, demande sa révocation et récupère le reçu auprès du
relais après une nouvelle perte de réponse. Le reçu reste en attente jusqu’à
la confirmation de l’instance.

Quand le serveur annonce `macro-server-schedules-1`, le client demande aussi
un horaire quotidien avant de révoquer le mandat. Il perd la réponse puis
relit le reçu une seule fois. Une exécution avec un serveur qui n’annonce pas
cette capacité ne valide pas la création de l’horaire.

Si la cible annonce `macro-server-launch-1`, Operate demande un lancement
manuel. Le banc intercepte la réponse, puis compare l’identifiant d’exécution
au reçu relu après cette perte simulée. Il exige un seul envoi et une seule
lecture. Le test du relais seul vérifie le transport des deux enveloppes
après reconnexion. Pour qualifier le lancement, la cible Rust doit annoncer
la capacité et vérifier le nombre d’exécutions dans SQLite.

Quand la cible annonce aussi `macro-server-inventory-1`, un nouveau client
Operate sans journal local demande l’inventaire et relit le mandat. Il doit
retrouver le déploiement, le prochain départ et l’exécution terminée avec
l’identifiant du reçu de lancement. La cible de test doit attendre la fin
du travail avant de traiter cette lecture. Sans cette capacité, le banc
vérifie seulement la compatibilité avec les versions précédentes.

Avec `--stop-run`, le banc garde la première requête du modèle en attente.
Operate doit pouvoir arrêter le travail et retrouver le reçu après la perte
de la réponse. Le test vérifie que le moteur reçoit un seul arrêt.

Avec `--question --stop-run`, le test Rust ouvre une question synthétique
dans la base et l’horloge du moteur pendant cette attente, comme dans
[les tests de contrôle](../../../src-tauri/crates/macro-server/tests/deployment/control.rs).
Operate lit la question dans l’inventaire, envoie une seule fois
`question.answer` et perd la réponse. Il relit le reçu une seule fois par
`operation.read`, actualise l’inventaire puis arrête l’exécution.

Cette question n’a pas de validateur. Le reçu attendu est donc `rejected` avec
`validation_failed`, et le moteur n’enregistre aucune réponse humaine.

Avec `--elicitation`, la question vient d’un
[serveur MCP jetable](../../../src-tauri/crates/macro-server/tests/support/elicitation.rs)
sur la boucle locale. Après le rapport publié, le test Rust démarre une seconde
exécution avec les interfaces publiques d’Argentic, sans modifier son journal.
Le serveur envoie `elicitation/create`. Argentic ouvre la question et compile
son schéma. Le test Rust vérifie d’abord que ce validateur refuse un texte trop
court. Operate répond ensuite « Lundi », perd la réponse du relais et relit un
reçu `applied`. Le serveur MCP doit recevoir cette valeur une seule fois et
l’exécution doit réussir.

**Ce scénario ne prouve pas qu’une version publiée peut poser une question MCP.**
Le banc tient compte de trois limites de Macro Server.

- `HostInspector` refuse les étapes `call` et les serveurs MCP.
- `Launches` impose une politique en lecture seule, avec laquelle Argentic
  refuse tout appel, et ne fournit pas d’autorisation MCP (`with_mcp_http`).
- le moteur de `Launches` est privé. Le validateur reste en mémoire dans le
  moteur qui a ouvert la question, et lui seul peut accepter la réponse.

L’exécution MCP est donc rattachée au déploiement par le test. Une doublure
enregistre l’opération et transmet le texte au moteur du test. L’inventaire,
les droits, la lecture des reçus et leur état `applied` viennent du code de
Macro Server. L’enregistrement et la traduction de la réponse par
`SpaceControls` ne sont pas couverts pour une réponse acceptée.

Une fois le flux Operate coupé, le client signale `offline` au banc Rust par
le tube de test et attend `revoke`. Dans le scénario avec modèle par défaut,
le planificateur produit un rapport hors ligne pendant cet intervalle.
Ces deux signaux sont internes au test et ne transitent pas par le relais.

## Utilisation

```ts
const relay = new TestRelay();
// relay.origin : https://127.0.0.1:<port>
// relay.certificate : seul certificat à accepter
await relay.stop();
```

Les options `now`, `pollMs` et `syncPage` servent à tester les expirations, l'attente
et la pagination.

`new TestRelay({ spaceRights: true })` donne au relais l'autorité de dater les
[droits de l'espace](../../../contracts/macro-pilot/v2/macro-server/contract.md#droits-de-lespace).
Il annonce alors `extensions: ["macro-server-space-rights-1"]` et joint la preuve
aux `mandate.validate` qui la demandent. Sans cette option, il n'annonce rien et
répond `forbidden` à une telle demande. `association.ts` et `recovery.ts` ne
l'activent pas.

### Routes HTTPS de l'instance

Les onze routes de `connect.md` sont servies sous `/pilot/v2/macro-server`.
Les preuves Ed25519 sont vérifiées avec `node:crypto`.

### Routes HTTPS de l’appareil

Sous le même préfixe, `POST /device/messages` traite les demandes du plan
Connect et `POST /device/deliveries` transmet les enveloppes scellées.
Le test croisé les appelle en HTTPS. Après `openDevice`, la méthode locale
`deviceToken(session_id)` fournit un jeton Bearer synthétique valable jusqu’à
`closeDevice`. Aucune route ne délivre ces jetons.

### Appels locaux

L’administration du banc reste locale. Les [attestations de recette](attestations.md)
exposent en HTTPS le résultat de certaines décisions à la machine concernée.

| Méthode | Rôle |
| --- | --- |
| `openDevice(compte)`, `closeDevice(session)` | Ouvrir ou fermer une session d'appareil synthétique. |
| `confirmThroughSpace(session, demande)` | Attend la décision HTTPS de l’espace, puis renvoie le reçu à l’appareil. |
| `confirm(session, demande, preuve)` | `association.confirm`. `preuve` remplace la vérification du HMAC par l'espace. |
| `request(session, demande)` | `association.read`, `mandate.revoke` et lecture du reçu de cette révocation. |
| `submit(session, enveloppe)` | Déposer une enveloppe scellée et attendre son unique résultat. |
| `revokeInstance(instance)` | Révoquer une instance définitivement. |
| `withdrawAccount(compte)` | Retirer un compte définitivement. Ses appareils perdent l'accès. Ses sessions de service restent ouvertes, mais `mandate.validate` répond `forbidden`. |

## Choix propres à ce relais

`connect.md` laisse ces points ouverts. Ils sont à décider avec le vrai relais.

| Sujet | Choix |
| --- | --- |
| `POST /offers` | Corps `{contract, challenge_id, offer, offer_sha256, machine_signature, space_signature}`, avec un seul défi pour les deux preuves. Réponse `{contract, association_id, offer_sha256, offer_token}`. |
| `POST /instances/{id}/sessions` | Corps `{contract, challenge_id, subject, signature}`, comme le producteur Rust. |
| Refus HTTP | `{contract, code}` avec 400, 401, 403, 404, 409, 413, 429 ou 503. Une demande à `/messages` refusée par une règle reçoit un message `error` avec 200. |
| Défi | Toute tentative le consomme. Une instance inconnue en reçoit aussi un. 256 défis en attente au plus. |
| Session | Un renouvellement avec la même génération conserve l'ancienne session jusqu'à son expiration. |
| Livraison | Remise une seule fois, 60 secondes au plus, 32 par instance. Une réponse perdue donne `unavailable`, jamais une seconde remise. |
| `execute_before` | 5 secondes au plus. |
| `rights.publish` | Une génération plus ancienne, ou la même avec un contenu différent, donne `stale_rights`. |

## Limites

- **HPKE.** Les tests Bun seuls utilisent des octets aléatoires. Le test croisé emploie AWS-LC aux deux extrémités.
- **Mandats.** Le relais ne connaît pas les mandats créés dans une publication scellée.
  `mandate.validate` accepte donc tout mandat non révoqué de l'instance.
- **Droits de l'espace.** La génération est celle de l'association et ne change
  jamais. `/recovery` garde la date du reçu, même après une preuve plus récente.
  Le retrait d'un compte n'est pas notifié à l'instance : elle l'apprend par le
  refus du renouvellement. L'extension n'est pas encore testée avec Rust.
- **Reçu de révocation.** Il ne devient `applied` qu'avec le `applied_through_sequence`
  d’un `mandate.validate` ou de la synchronisation suivante. Lire une page
  sans confirmer son application laisse son reçu en attente.
- **Producteur Rust.** Le test croisé utilise le client HTTPS Rust. L’appareil et le relais sont dans le même processus Bun. Le producteur lit la confirmation par HTTPS.
- **Invitations et remplacement.** Le relais simule les attestations. Le test croisé
  vérifie l’acceptation et le retrait de l’autorisation de la machine. L’admission
  par le service installé, la persistance du relais et la charge restent à vérifier.
