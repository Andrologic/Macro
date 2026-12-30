# Attestations d’état du relais de recette

Ce protocole de test fournit au banc Rust les réponses que demandent
[`RelayVerifier`](../../../src-tauri/crates/macro-server/src/host/system.rs) et
[`release_hold`](../../../src-tauri/crates/macro-server/src/recovery/hold.rs).
**Ce n’est pas un format convenu avec Macro Connect.**

Une attestation est une réponse HTTPS lue au moment de la décision. Le relais ne la
signe pas : seul le client qui a ouvert la connexion TLS peut s’y fier. Une copie
transmise par un espace ne prouve rien.

## Routes

Toutes sont en `POST` sous `/pilot/v2/macro-server`, avec des corps à champs fermés
et `contract: "macro-server-1"`. Les défis suivent
[`connect.md`](../../../docs/macro-server/connect.md#défi-et-preuves-de-possession) :
deux minutes, un seul usage, même après un échec. La signature Ed25519 couvre
`canonicalJson({domain, value: {relay_origin, challenge, subject}})`.

| Route | Accès |
| --- | --- |
| `/machines/{id}/state/challenges`, `/instances/{id}/revocation/challenges` | Libre. Corps `{contract}`. |
| `/machines/{id}/state` | Clé de la machine, domaine `macro-server-1/machine-state-proof` |
| `/instances/{id}/revocation` | Clé de signature de l’instance, même révoquée, domaine `macro-server-1/instance-revocation-proof` |
| `/instances/{id}/recovery` | Session de service de la nouvelle instance |

Les deux routes signées reçoivent `{contract, challenge_id, subject, signature}`.

### État pour l’hôte

La clé de la machine est celle de sa première association confirmée. Elle reste
imposée après la révocation de toutes ses instances. Une nouvelle instance ne peut
pas reprendre les clés d’une instance révoquée. Réponse :
`{contract, challenge_id, subject, observed_at, result}`.

| Méthode Rust | `subject`, avec `kind` et `machine_id` | `result` |
| --- | --- | --- |
| `replacement` | `instance.replacement`, `space_id`, `account_id`, `revoked_instance_id`, `instance_id` | `{revoked_at}` |
| `acceptance` | `invitation.acceptance`, `invitation_id`, `account_id` | `{accepted_at}` |
| `guest_authorization` | `guest.authorization` | `{authorization: "active" \| "withdrawn"}` |

- **Remplacement.** L’ancienne instance est révoquée et la nouvelle est active, pour
  la même machine, le même espace et le même compte, lors d’une seule lecture.
- **Acceptation.** Elle est définitive et reste attestée après un retrait de la
  machine. L’hôte contrôle l’autorisation à part.
- **Autorisation.** Une machine jamais autorisée reçoit `withdrawn`.

### Levée de la retenue

L’espace restauré envoie `{contract, former_instance_ids}` à `/recovery`, avec
32 identifiants distincts au plus :

```json
{
  "contract": "macro-server-1",
  "observed_at": "2026-12-23T12:00:00.000Z",
  "association": {
    "account_id": "account-demo", "instance_id": "instance-new",
    "rights_generation": 1, "rights_validated_at": "2026-12-23T11:59:00.000Z"
  },
  "former": [{
    "instance_id": "instance-old", "state": "revoked",
    "revoked_at": "2026-12-22T11:00:00.000Z", "acknowledged_at": null
  }]
}
```

| Réponse | Valeur Rust |
| --- | --- |
| `association` et origine configurée du client | `Reassociation`. La génération et la date sont celles du reçu, que `record_association` compare ensuite. |
| `acknowledged_at` renseigné | `StopProof::Acknowledged` |
| `state: "revoked"` sans accusé | `StopProof::Revoked` avec `revoked_at` et `observed_at`. `release_hold` contrôle les 24 heures. |
| `state: "active"` | Aucun `FormerStop`. Révoquer d’abord. |

L’ancien serveur utilise `/revocation` avec le sujet
`{account_id, instance_id, space_id, applied}`. `applied: false` lit l’état.
`applied: true` confirme l’arrêt, uniquement après l’avoir enregistré localement et
avoir empêché tout nouveau départ. Réponse : `{contract, challenge_id, observed_at}`
et les quatre champs d’un élément de `former`. Répéter l’accusé conserve sa date.

## Refus

Un refus vaut `{contract, code}` et n’est jamais une preuve.

| Statut | Cause |
| --- | --- |
| 400 | Forme invalide |
| 401 | Clé, défi, session ou identité refusés, y compris une machine ou instance inconnue |
| 404 | Ressource absente ou appartenant à un autre compte, espace ou machine |
| 409 | État non atteint : ancienne instance active, nouvelle révoquée, invitation en attente, accusé sans révocation |
| 429 | Trop de défis en attente |

## Règles pour le client Rust

1. Accepter uniquement le certificat du relais et l’origine de la demande, sans
   redirection ni proxy.
2. Demander un défi et l’état **pendant** l’appel du vérificateur. Ne conserver
   aucune réponse pour une décision ultérieure.
3. Exiger l’égalité de `challenge_id` et de tout le `subject`, puis refuser tout champ
   inconnu. Une erreur réseau ou un refus donne `ProofRefused`.
4. Remplacer l’instance chez l’hôte, lire `/recovery`, puis lever la retenue et
   enregistrer l’association en une transaction. `reassociation::resume` impose cet ordre.

## Scénario de test

Ces appels Bun simulent l’administration et les appareils. Ils n’ont pas de route.

| Méthode | Effet |
| --- | --- |
| `revokeInstance(instance)` | Révocation définitive. L’identifiant et la première date restent au registre jusqu’à l’arrêt du relais. |
| `authorizeGuests(machine, actif)` | Décision de l’opérateur du relais |
| `invite(instance, invitation, compte, échéance en ms)` | Invitation depuis une instance personnelle |
| `acceptInvitation(session, invitation)` | Acceptation par une session du compte invité |

Pour simuler 24 heures sans fausser la date des droits, l’option `now` peut renvoyer
une heure passée pendant le seul appel à `revokeInstance`.

```bash
bun test ./dev/macro-server/relay/relay.test.ts
```

### Restauration entre deux espaces

Le [test Rust](../../../src-tauri/crates/macro-server/src/recovery/tests/relay.rs)
restaure la sauvegarde d’un espace dans un autre répertoire avec une
nouvelle identité. Le relais confirme les deux instances du même compte.
La seconde ne peut démarrer aucun travail tant que la première reste active.
Après révocation, deux scénarios vérifient la levée de la retenue.

- Sans réponse de l’ancienne instance, le refus persiste à 24 heures moins
  une milliseconde. La retenue peut être levée à 24 heures exactement.
- Si l’ancienne instance confirme le retrait, la reprise est immédiate.
  Le test ferme l’ancien espace avec [`recovery::withdraw`](../../../docs/macro-server/spaces.md#fermer-lancien-serveur),
  contrôle l’admission après réouverture et envoie un accusé signé à `/revocation`. La nouvelle instance
  obtient cette confirmation par sa propre session HTTPS.

Dans les deux cas, les mandats restent révoqués et les connexions doivent
être réautorisées.

Depuis la racine du dépôt sous Linux, avec Bun, les dépendances du projet
et OpenSSL disponibles, lancer ces scénarios avec la commande suivante.

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --lib recovery::tests::relay -- --ignored
```

Les espaces partagent la même machine de test. Pendant la retenue, seule
l’horloge du relais avance. La reprise passe par `reassociation::resume`, avec un
hôte simulé derrière un vrai socket Unix et un vrai fichier de politique.

Après la levée de la retenue, le banc accorde un nouveau mandat synthétique
à la cible. Les [deux planificateurs](../../../src-tauri/crates/macro-server/src/recovery/tests/relay/departures.rs)
traitent la même échéance, puis recommencent avec de nouveaux objets.
Sur la source, l’admission est fermée après accusé ou le mandat a expiré après
le délai. Dans les deux cas, SQLite contient un seul nouveau départ sur la
cible et aucun sur la source. Les lanceurs de test écrivent les reçus sans
appeler de modèle. La recette suivante réunit ces étapes avec le paquet installé.

### Transfert entre deux machines associées

[`transfer.sh`](../system-test/transfer.sh) déplace un espace personnel entre deux
VM Ubuntu 24.04 jetables. Chacune a son paquet, son hôte, son coffre et son compte
Linux. Le relais de recette et un modèle synthétique restent sur la machine de
développement. Les VM ne les joignent que par des tunnels SSH, que la recette coupe
à volonté. Le modèle compte les requêtes de chaque machine.

```bash
TMPDIR=/dev/shm bash dev/macro-server/system-test/transfer.sh <paquet.deb> <image Ubuntu>
```

Deux rapports quotidiens sont publiés sur la source, à deux échéances. La sauvegarde
les contient tous les deux, puis la source reprend son service.

| Étape | Source | Cible | Requêtes au modèle (source, cible) |
| --- | --- | --- | --- |
| Restauration, puis `macro-server-setup start` | Active | Refus `SPACE_ADMISSION_CLOSED`, aucun lien, service arrêté (78) | 0, 0 |
| Nouvelle instance confirmée | Active | `FORMER_SERVER_ACTIVE` | 0, 0 |
| Révocation, tunnel de la source coupé | Active hors ligne | `FORMER_SERVER_ACTIVE` | 0, 0 |
| Première échéance | Un départ, mandat encore valide | Retenue, aucun départ | 2, 0 |
| Tunnel rétabli, retrait puis accusé | Service refusé (78), aucun mandat | `Recorded`, service actif | 2, 0 |
| Clé du modèle et second rapport réautorisés | Refusée | Même échéance conservée | 2, 0 |
| Seconde échéance | Aucun départ | Un départ | 2, 2 |
| Redémarrage des deux VM | Refusée | Active, aucun nouveau départ | 2, 2 |

Un rapport demande deux requêtes au modèle. La cible inscrit la première échéance
comme refusée et ne la rattrape pas. Avant la révocation, la source refuse aussi de
se retirer.

Le binaire Rust propose désormais [`withdraw` et `resume`](../../../docs/macro-server/connect.md#transfert-dun-espace-personnel).
La [variante `--connect`](../system-test/transfer.md) utilise ces commandes du
paquet avec le service Macro Connect local et des comptes synthétiques.
La recette historique pilote chaque lecture à la demande. Un
[binaire de test](../../../src-tauri/crates/macro-server/src/recovery/tests/relay/machines.rs)
exécute ces deux étapes sous le compte de l’espace, avec sa clé systemd, l’hôte
installé et sa politique. La recette vérifie que le paquet ne le contient pas.
Le délai de 24 heures sans accusé reste vérifié par le test Rust ci-dessus.

Le 24 décembre 2026, **68 contrôles ont réussi** en 179 secondes sur ARM64, avec un
paquet contenant un binaire de développement. Les 68 contrôles ont également
réussi en 185 secondes avec le paquet optimisé de `9bc2fad53` (Argentic
`eda18da2`) et l’installateur de `b85dc7b1f`. Dans les deux cas, le retrait et
la reprise ont utilisé le binaire de test. Sur x86-64, les 68 contrôles
ont réussi en 492 secondes avec le paquet de `02b0eb898` (Argentic `eda18da2`).

### Remplacement par le socket de l’hôte

Le [test Rust](../../../src-tauri/crates/macro-server/src/host/service/tests/relay.rs)
envoie `space.replace` au socket Unix servi par le code réel de `Host`. L’espace et
la machine sont simulés : comptes, unités et propriétaires des fichiers.
`host.db`, les politiques et la clé de la machine sont de vrais fichiers temporaires.

Le vérificateur du banc ignore les octets `proof` transmis par l’espace. Pendant la
décision, il demande lui-même un défi et l’état au relais, avec la clé de la machine
et le seul certificat du relais. Il applique les règles ci-dessus.

| Demande de l’espace | Réponse du relais au banc | Résultat |
| --- | --- | --- |
| Fausse attestation pour une instance inconnue | 404 | `PROOF_REFUSED` |
| Copie d’une attestation authentique, nouvelle instance révoquée depuis | 409 | `PROOF_REFUSED` |
| Instance active, mais certificat du relais non reconnu | Aucune | `PROOF_REFUSED` |
| Même demande, avec le bon certificat | Attestation exacte | Instance remplacée, révision augmentée de 1 |
| Retour à la première instance révoquée | 409 | `PROOF_REFUSED` |
| Répétition de la demande réussie, relais arrêté | Non consulté | Même résultat, sans nouvelle révision |
| Nouvelle demande, relais arrêté | Aucune | `PROOF_REFUSED` |

Aucun refus ne modifie l’espace. Les fichiers de l’espace propriétaire restent
identiques pendant tout le test.

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --lib host::service::tests::relay -- --ignored
```

Ce vérificateur n’existe que dans le test. Le service installé garde `NoRelayProof`
et refuse tout remplacement.

### Restauration sur la même machine

`a_space_restored_in_place_resumes_only_with_the_attested_instance`, dans le même
fichier, restaure un vrai espace et lui associe une nouvelle instance. L’hôte simulé
suit la décision du même vérificateur. Avec un certificat non reconnu, l’hôte garde
l’ancienne instance et la retenue persiste. Avec l’attestation exacte, la reprise est
immédiate. La commande précédente lance aussi ce test.

## Limites

- **Hôte installé sans réseau.** Son unité impose `PrivateNetwork=yes`. Il ne peut pas
  interroger ces routes, et `proof: &[u8]` ne transporte pas l’authenticité de TLS. Le
  banc Rust interroge donc le relais lui-même.
  Le service réel exige une décision, par exemple une attestation signée par le relais
  sur un défi créé par l’hôte.
- **Signature de la machine.** `machine.sign` ne connaît pas encore le domaine
  `machine-state-proof`. Le test Rust signe avec une clé synthétique.
- **Offre de la nouvelle instance.** `machine.sign` ne signe que l’offre d’un espace
  propriétaire qui n’est pas encore associé. Le banc signe donc lui-même les offres
  avec la clé de la machine. Le parcours réel doit encore prévoir cette signature
  avant un remplacement.
- **Accusé.** Le relais prouve qui a confirmé l’arrêt, pas que l’arrêt a eu lieu.
- **Invitations.** Ni leur annulation, ni leur lien avec l’association de l’espace
  invité ne sont simulés.
- **Raccord.** Le [test Rust](../../../src-tauri/crates/macro-server/src/connect/https/tests.rs)
  lit l’autorisation active, vérifie l’acceptation d’une invitation et relit
  l’autorisation après son retrait par `association.ts`. Cette lecture ne crée
  aucun espace invité. L’état disparaît avec le relais.
