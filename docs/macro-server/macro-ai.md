# Macro AI dans les espaces invités

**Livrable I3, lots 5A à 5C.** Le module
[`macro_ai`](../../src-tauri/crates/macro-server/src/macro_ai.rs) gère l’accès de
service d’un espace invité et son plafond quotidien, selon le
[cahier des charges](../macro-server.md#limites-et-coûts).

Aucune exécution n’appelle encore ce module et aucun adaptateur vers le vrai
service n’existe. Les tests utilisent un service simulé, en mémoire ou sur
la boucle locale en HTTPS.

[Règles](#règles) · [Accès](#accès-de-service) · [Appels](#appels-et-plafond) ·
[Interface](#interface) · [Limites](#limites) · [Décisions attendues](#décisions-attendues)

## Règles

- **Fermé par défaut.** Sans service, sans accès ou sans plafond, tout appel est
  refusé. `NoMacroAi` est le service d’un serveur qui n’en a pas.
- **Aucun recours à un autre fournisseur.** Le module ne connaît que le service
  injecté. Une panne donne une erreur. Un espace invité ne peut pas non plus ouvrir le
  [catalogue des fournisseurs personnels](../../src-tauri/crates/macro-server/src/connections/providers.rs).
- **Réservé aux invités.** L’espace du propriétaire reçoit `provider_forbidden`.
- **Distinct de Desktop.** L’accès ne reprend ni l’identité d’installation, ni l’adresse,
  ni le jeton de [l’activation Desktop](../../src-tauri/src/ai/macro_ai.rs).
- **Aucune valeur produit.** Ni la migration ni le code ne fixent de plafond, d’unité
  ou d’heure de renouvellement.

## Accès de service

Chaque instance Connect a son propre accès, conservé dans le
[coffre de l’espace](spaces.md#coffre) comme une connexion de classe `model`. Sa
liaison couvre l’espace, l’origine du relais, le compte, l’instance et l’adresse du
service. Une nouvelle instance ou une nouvelle adresse demande donc un nouvel accès.
Une restauration impose aussi d’en redemander un.

`provision` obtient l’accès, `renew` le remplace. Les deux exigent une politique ouverte.
Après une réponse perdue, le service reçoit de nouveau le même identifiant d’opération.

`withdraw` retire l’accès **définitivement** pour cet espace :

1. SQLite enregistre le retrait. Tout nouvel appel est refusé, même après redémarrage.
2. Le coffre efface l’accès. Une ouverture en cours est annulée à son retour.
3. Le service est prévenu. Tant qu’il ne confirme pas, `service_confirmed` vaut `false`.
   Répéter la commande relance cette seule étape.

La réponse d’un appel en cours lors du retrait n’est pas transmise. Sa mesure est
conservée. L’arrêt des exécutions et la fermeture de la politique relèvent de l’hôte.

## Appels et plafond

Tous les appels d’un espace, revues comprises, partagent un compteur. Il vit dans
la base de l’espace et ne concerne donc que cet invité.

Avant l’envoi, une transaction `BEGIN IMMEDIATE` vérifie la politique, la retenue, le
compte, le retrait, l’exécution active, l’accès et le plafond. Elle **réserve la
consommation maximale** annoncée par l’appelant. L’adaptateur reçoit ce
maximum et l’unité de la révision utilisée pour la réservation. Le service
doit faire respecter cette borne. Des appels simultanés ne peuvent donc
pas dépasser ensemble le plafond. Un appel dont le maximum dépasse le reste est refusé,
même si une partie du plafond est encore libre.

| État | Situation | Décompte |
| --- | --- | --- |
| `reserved` | Appel en cours | Maximum réservé |
| `measured` | Mesure reçue | Mesure, même supérieure au maximum |
| `missing` | Mesure absente, réponse perdue ou arrêt du serveur | Maximum réservé, signalé à part |
| `released` | Certitude que le service n’a rien traité | Rien |

- `record_measure` remplace une mesure manquante par un relevé tardif.
- Répéter un `call_id` n’envoie rien et rend l’état connu. Un autre contenu donne
  `OPERATION_CONFLICT`. La réponse du modèle n’est pas conservée.
- Un appel compte dans la journée de sa réservation. L’heure utilisée est
  `max(horloge, clock_floor_ms)`. Reculer l’horloge ne renouvelle rien.
- Le renouvellement suit une heure locale dans un fuseau IANA, changements d’heure compris.
- Un nouveau plafond s’applique aussitôt à la consommation déjà enregistrée. Un
  changement d’unité bloque les appels jusqu’au renouvellement suivant si la journée
  contient déjà des appels.
- Comme pour le moteur, un espace `suspended` termine ses travaux. Un retrait ou la
  perte de l’autorisation de la machine bloque aussi les appels en cours d’exécution.

La [migration 59](../../src-tauri/src/db/migrations/059_server_macro_ai.sql) ajoute
`server_macro_ai_withdrawal`, `server_macro_ai_limits` et `server_macro_ai_calls`.
Desktop les installe sans jamais y écrire. Elles contiennent l’empreinte des demandes,
jamais leur contenu.

## Interface

```rust
let ai = MacroAi::open(store, service, clock).await?; // une fois par processus
ai.provision(&command).await?;
ai.set_limit(&command, expected_revision, &limit).await?;
match ai.call(request).await? {
    CallOutcome::Answered { body, units } => { /* units: None = mesure absente */ }
    CallOutcome::Replayed(state) => { /* rien n’a été envoyé */ }
}
let consumption = ai.consumption().await?; // None sans plafond
```

L’adaptateur réalise `MacroAiService` : `destination`, `open_access`, `close_access` et
`call`. Il ne réessaie pas seul un appel. Il ne signale `Unavailable` ou `AccessRejected`
que s’il est **certain** que rien n’a été consommé. Tout doute donne `Interrupted`.

`set_limit`, `provision`, `renew` et `withdraw` sont des commandes d’administration.
L’appelant vérifie leur auteur. Elles ne doivent jamais être exposées à l’invité.

| Code | Sens |
| --- | --- |
| `MACRO_AI_UNAVAILABLE` | Service absent ou en panne, rien n’est décompté. |
| `MACRO_AI_ACCESS_REQUIRED` | Aucun accès utilisable pour cette instance. |
| `MACRO_AI_ACCESS_REJECTED` | Accès refusé par le service, à renouveler. |
| `MACRO_AI_WITHDRAWN` | Accès retiré définitivement. |
| `MACRO_AI_LIMIT_UNSET` | Aucun plafond défini. |
| `MACRO_AI_LIMIT_REACHED` | Reste insuffisant, avec l’heure du renouvellement. |
| `MACRO_AI_UNIT_CHANGED` | Unité modifiée pendant la journée. |
| `MACRO_AI_LIMIT_CONFLICT` | Plafond modifié entre-temps. |
| `MACRO_AI_MEASURE_CONFLICT` | Appel en cours ou déjà conclu autrement. |
| `MACRO_AI_OUTCOME_UNKNOWN` | Réponse perdue, maximum décompté. |
| `RUN_NOT_ACTIVE` | Exécution absente de l’espace ou terminée. |

## Recette HTTPS locale

Sous Linux, avec Bun, OpenSSL et les dépendances du dépôt, lancer depuis la racine

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml -p macro-server --test macro_ai -- --include-ignored
```

Le [service temporaire](../../dev/macro-server/relay/macroAi.ts) écoute sur
`127.0.0.1` avec un certificat éphémère. Deux espaces invités déploient le même
système avec les mêmes identifiants locaux. Dans chaque espace, le vrai
`Planner` traite deux échéances quotidiennes, les 11 et 12 janvier 2026 à
8 h, heure de Paris. L’horloge est simulée. Le test vérifie qu’aucun départ
n’a lieu une milliseconde avant chaque échéance.

Le [lanceur de test](../../src-tauri/crates/macro-server/tests/macro_ai/planner.rs)
vérifie l’autorisation, crée les lignes d’exécution et les lie à l’échéance
dans une seule transaction. Le banc utilise l’identifiant renvoyé par le
planificateur pour appeler Macro AI. Il écrit lui-même le verdict et le champ
`results.report` à partir de la réponse HTTPS. Il n’exécute pas Argentic.

Le premier matin, chaque invité reçoit un rapport qui identifie son espace
et son appel, pour trois unités. Après chaque échéance, le test ferme et rouvre
les deux bases et leurs coffres, recrée les planificateurs et vérifie les
rapports et les mesures par exécution. Les passages répétés et la reprise
ne créent qu’un départ et une exécution par échéance dans chaque espace.

Le deuxième matin, les compteurs ont été renouvelés. Les deux invités
envoient le même identifiant d’appel. Chacun reçoit la réponse de son espace.
Le premier rejoue sa demande sans nouvelle consommation.

Le service retient ensuite un appel de chaque compte. Une fois les deux arrivés,
le test retire l’accès du premier, puis libère les réponses une par une avec des
mesures différentes.

| Invité | Résultat de l’appel en vol | Décompte |
| --- | --- | --- |
| Retiré | `MACRO_AI_WITHDRAWN`, réponse non transmise | Sa mesure remplace sa réservation. |
| Autre | Sa propre réponse, après la fin de l’appel retiré | Réservation intacte jusqu’à sa mesure. |

Le premier ne peut plus envoyer d’appel. Il conserve son rapport de la veille
et termine la journée à cinq unités, sans nouveau rapport. Le second reçoit
son nouveau rapport et continue jusqu’au plafond de sept unités.
L’ordre dépend des signaux du test, sans délai d’attente fixe. Les routes `/held` et
`/release` servent seulement à ce pilotage.

Les unités sont fictives. Le service simulé laisse finir un appel déjà admis après
la fermeture de l’accès. Le comportement du service réel reste à définir. Ce test ne vérifie ni la facturation, ni la preuve
d’autorisation de la machine, ni la journalisation du service réel.

## Limites

- Le lancement d’un espace invité, l’adaptateur Argentic, les commandes de l’hôte et
  l’affichage dans Operate restent à raccorder.
- La réponse arrive en une fois. Un flux demandera une évolution du contrat.
- L’appelant doit fournir un maximum fiable. Un maximum trop faible permet un
  dépassement, limité à cet appel et aux appels simultanés.
- Restaurer une ancienne sauvegarde restaure aussi ses compteurs. Seul un décompte tenu
  par Macro AI peut empêcher cette perte.
- Les lignes d’appels ne sont pas encore purgées.
- Les autres limites de la bêta (déploiements, durée active, conservation) sont hors de
  ce module.

Les [tests](../../src-tauri/crates/macro-server/tests/macro_ai.rs) couvrent deux invités,
le redémarrage, l’interruption d’un appel, la concurrence, le retrait, l’idempotence et les
mesures absentes. Ils simulent aussi le propriétaire `root` des politiques. Les deux espaces
partagent le même compte Linux.

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --test macro_ai
```

## Décisions attendues

**Produit**

- Le plafond, son unité, l’heure et le fuseau du renouvellement.
- Le traitement des mesures absentes. Le décompte du maximum est un choix prudent à confirmer.
- L’auteur autorisé à changer le plafond et la durée de conservation des appels.

**Service Macro AI**

- Le protocole d’ouverture, de renouvellement et de fermeture d’un accès, sa durée et la
  preuve que l’exploitant autorise encore la machine.
- L’unité des mesures, leur présence dans chaque réponse et un relevé consultable après coup.
- La reconnaissance d’un `call_id` répété et un décompte indépendant par instance.
- Le catalogue des modèles et le modèle par défaut des invités.
- La journalisation et la conservation réelles, à comparer avec la notice d’invitation.
