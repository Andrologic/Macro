# Association initiale du serveur personnel

`macro-server associate` crée une offre, affiche son lien, attend la confirmation
du propriétaire, puis demande à l’hôte de démarrer l’espace. Les messages et les
droits viennent du [contrat F3](../../contracts/macro-pilot/v2/macro-server/contract.md#association),
les preuves et les routes du [producteur Connect](connect.md).

L’offre et le service installé partagent le même libellé et la même suite HPKE.
Le relais de recette accepte ces échanges avec des comptes fictifs. Le parcours
avec un compte réel reste à valider avec Macro Connect.

## Utiliser

```sh
sudo macro-server-setup start
```

Cette commande sert à la première association et à toutes les reprises.
[`macro-server-setup`](../../dev/macro-server/package/macro-server-setup) démarre
l’hôte, puis choisit selon l’état.

| État | Action |
| --- | --- |
| Unité active | Rien à associer. Activer l’hôte au démarrage de la machine. |
| Unité refusée (`78`) ou jamais lancée, politique `associationRequired` | Lancer `associate` et afficher un lien. |
| Hôte déjà actif, politique ouverte, unité arrêtée | Lancer `associate`, qui fait redémarrer l’unité par l’hôte. Aucun lien. |
| Espace suspendu, retiré ou autre échec | Signaler l’échec. Ne rien associer. |

`associate` s’exécute dans l’unité temporaire
`macro-server-associate-<SpaceId>.service`, avec le compte `ms-<SpaceId>` et la clé
`space-kek` déchiffrée par systemd. `root` n’ouvre jamais l’espace. La sortie va au
terminal par `--pipe`, sans passer par le journal. L’hôte n’est activé au
démarrage de la machine que si l’unité de l’espace est active.

Le lien a la forme
`https://<relais>/#association_id=…&offer_sha256=…&secret=…`. Le secret reste dans le
fragment. **Quiconque possède le lien peut s’associer au serveur** tant que l’offre
est ouverte. Ne pas rediriger la sortie de la commande vers un fichier partagé.

Garder le terminal ouvert. Dans Desktop, ouvrir **Paramètres → Macro Connect**,
se connecter sur le même relais et choisir **Associer un serveur**. Coller le
lien. Comparer le nom de la machine et l’empreinte de l’offre affichée sous
`Offer SHA-256` dans le terminal avec ceux de Desktop avant de confirmer.
Les 64 caractères doivent correspondre. L’empreinte de la clé qui signe le
paquet Linux sert uniquement à l’installation.

Si une confirmation est refusée et que l’offre reste ouverte, vérifier le
relais et le lien avant de le coller à nouveau. Après expiration ou interruption
(code 75), relancer `sudo macro-server-setup start` et comparer la nouvelle
empreinte. Une offre dure 15 minutes.

## Déroulement

1. Prendre le verrou, contrôler la politique et ouvrir le stockage.
2. Demander `space.self` à l’hôte. Refuser avant toute offre un espace restauré,
   déjà associé ou qui ne pourrait pas enregistrer l’instance.
3. Remplacer la paire de clés de l’espace, puis enregistrer une offre de 15 minutes
   signée par la machine et l’espace. Afficher le lien.
4. Interroger le relais. Une preuve fausse est signalée et l’offre reste ouverte,
   jusqu’à dix refus. Après une coupure, réessayer avec un délai de 1 à 30 secondes.
5. Enregistrer l’association, le premier appareil et le reçu dans SQLite.
6. Fermer la base, puis **vérifier que le verrou est libre**. SQLite peut le
   retenir un instant après la fermeture, et systemd ne relance pas une unité qui
   trouve l’espace verrouillé.
7. Demander `space.bind`, cinq fois au plus. L’hôte ouvre la politique et démarre
   l’unité avant de répondre.

## Interruptions

| Moment | Résultat | Commande suivante |
| --- | --- | --- |
| Avant une confirmation, ou offre expirée | Code 75. Rien n’est enregistré. L’ancien lien est inutilisable. | Nouvelle offre, nouvelles clés, nouveau lien. |
| Confirmation acceptée, réponse perdue | L’attente continue jusqu’à l’expiration de l’offre, ou une minute après une demande d’arrêt. La même livraison rend le même reçu. | |
| Résultat toujours inconnu, ou processus tué avant l’enregistrement | Code 78 si la commande peut le signaler. Une instance peut exister dans Connect. | **La révoquer dans Connect**, puis recommencer. |
| Association enregistrée, hôte sans réponse | Code 74. | L’instance enregistrée est réutilisée, sans lien. |
| Réponse de l’hôte perdue | `space.bind` est répété sans second effet. | Idem. |

`SIGINT`, `SIGTERM` et `SIGHUP` demandent l’arrêt. Le script le transmet par
`systemctl stop` et attend le vrai résultat de la commande. S’il a été tué, son
exécution suivante arrête d’abord l’unité temporaire restante.

| Code | `macro-server associate` | `macro-server-setup start` |
| --- | --- | --- |
| `0` | Espace associé et démarré | Hôte et espace actifs |
| `69` | Contrat absent du relais | `69` |
| `73` | Verrou tenu par un autre processus, espace pas encore associé | `1` |
| `74` | Panne passagère du relais, de l’hôte ou de SQLite | `1` |
| `75` | Lien expiré ou arrêt demandé | `75` |
| `78` | Refus, ou instance à révoquer | `1` |

Après un échec, le script arrête l’hôte s’il l’avait démarré lui-même. Un hôte qui
servait déjà d’autres espaces continue.

## Interfaces

| Élément | Rôle |
| --- | --- |
| [`host_client::association::associate`](../../src-tauri/crates/macro-server/src/connect/host_client/association.rs) | Toute la séquence. Reçoit le `SpaceStore`, seul détenteur du verrou, le nom de la machine, l’horloge, une `Composition`, le créateur de clés, le signal d’arrêt et un observateur. |
| `Event::Link`, `Event::Relay`, `Event::Rejected` | Lien à afficher, état du relais, preuve refusée. |
| `Outcome` | `Associated` ou `Resumed`. |
| `AssociateError` | `Refused`, `Expired`, `Interrupted`, `Unsettled`, `Unbound`. |
| `Owner::bind` | Même signature. Vérifie désormais que le verrou est libre avant `space.bind`. |

## Limites

- Le relais, l’appareil et l’hôte sont des doubles dans les tests de la séquence.
  Le vrai espace, sa politique, son verrou et un socket Unix sont utilisés.
  Le script est testé avec un `systemd-run` simulé, puis
  [en VM](installation.md#installation-et-mise-à-jour-en-une-commande) avec le relais de
  test et Macro Connect local.
- Le chemin du lien et son ouverture dans Desktop restent à valider avec C6.
- Une instance créée mais non enregistrée ne peut pas être récupérée : le secret de
  l’offre est perdu avec le processus.
- L’horloge du serveur peut retarder un peu sur celle du relais. La commande attend
  alors de l’avoir rattrapée, dans la limite de l’offre.
- Après une restauration, utiliser le [remplacement d’instance](spaces.md#remplacer-une-instance-révoquée).
  `associate` refuse cet espace.
- Deux exécutions simultanées du script ne se partagent pas l’offre. La seconde
  arrête la première.

## Vérifier

```sh
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --lib --bins -- host_client cli::
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --test space_service
TMPDIR=/dev/shm MACRO_SERVER_REQUIRE_SANDBOX=1 bun test --timeout=60000 ./dev/macro-server/package.test.ts -t installation
```

Les tests Rust demandent `cc`. Chacun relance le binaire de test avec
[`owners.c`](../../src-tauri/crates/macro-server/tests/support/owners.c), qui présente les
fichiers de l’hôte comme ceux de `root`.
