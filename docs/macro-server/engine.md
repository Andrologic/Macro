# Frontière du moteur commun

Desktop et le serveur personnel partagent la compilation,
la vérification des captures, l’admission transactionnelle et le rattachement au
superviseur. Le service installé utilise ce moteur pour les départs manuels et planifiés. Voir le [cahier des charges](../macro-server.md) et le
[plan](../macro-server-implementation-plan.md).

## Découpage Cargo

| Paquet | Rôle |
| --- | --- |
| `macro` (`src-tauri/`) | Application Desktop, commandes IPC et adaptateur Tauri. |
| [`macro-engine`](../../src-tauri/crates/macro-engine/src/lib.rs) | Interface de l’hôte et lancement commun des archives. Ne dépend ni de Tauri ni de `macro`. |
| [`macro-server`](../../src-tauri/crates/macro-server/src/main.rs) | Hôte Linux en cours de réalisation (C2). `space --space-id <id> --root <chemin>` vérifie l’identité, verrouille la racine et contrôle la politique de l’hôte avant de lire la clé et d’ouvrir le stockage. Une racine déjà verrouillée donne le code 73 et un refus de la politique donne le code 78. Un espace personnel associé démarre le [service résident](connect.md#service-de-lespace). |

Les trois paquets partagent `Cargo.lock` et la révision Argentic déclarée dans
`[workspace.dependencies]`. Sans option `-p`, Cargo continue de cibler Desktop.

Sous Linux, exécuter ces tests avec un compte ordinaire (UID différent de 0).
Le serveur refuse de démarrer un espace sous root avant de vérifier ses dossiers.

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-engine -p macro-server
```

Un test inspecte les dépendances résolues de `macro-server` pour la plateforme
courante et refuse Tauri, WebView, GTK et le paquet Desktop.

## Interface

- **`SpaceId`** est l’identité opaque d’un espace, associé à une seule instance
  Connect. Elle suit le format `opaqueId` de Connect (8 à 128 caractères).
  Elle ne donne aucun droit. Seul le [type strict du serveur](spaces.md#identités)
  peut servir à nommer un dossier Linux.
- **`PrivateRoot`** ouvre un dossier existant désigné par un chemin absolu,
  sans emplacement par défaut ni création. `resolve_existing` refuse les chemins
  et les liens symboliques qui en sortent. Une ressource absente et une ressource
  extérieure donnent la même erreur.
- **`Space`** réunit l’identité et les racines. Desktop conserve ses deux
  emplacements actuels avec `with_engine_root`, qui désigne sa racine de configuration.
- **`EngineHost`** fournit les services d’un seul espace. `host_context` les
  assemble en `HostContext` Argentic.

| Contexte convenu en 0C | Fourni par |
| --- | --- |
| Identité et racine privée | `EngineHost::space` |
| Autorisations | `policy`, avec les droits capturés au lancement ou à la reprise dans `PolicyCapture` |
| Accès au modèle | `argentic_adapter`, et `codex_auth_file` si l’hôte l’autorise explicitement |
| Accès réseau | `network` |
| Destination des événements | `events`. Le journal Argentic reste la source de l’état des exécutions. |
| Version | `macro_engine::VersionInput` reçoit l’archive ouverte et sa provenance |

Les erreurs du moteur gardent le type `EngineFailure` d’Argentic. Sans interface
pour y répondre, une demande d’accès privé est indisponible par défaut.

## Inspection d’une publication

Desktop et le serveur utilisent le même [inventaire AgSDL](../../src-tauri/crates/macro-engine/src/requirements.rs)
et les mêmes [réglages de lancement](../../src-tauri/crates/macro-engine/src/settings.rs).
L’inventaire distingue les usages accessibles, les déclarations seules et les
usages indéterminés. Il ne contacte aucun service et n’accorde aucun droit.

Le serveur ouvre l’archive reçue, vérifie les réglages et valide les entrées
typées avec le schéma de la version. Dans le scénario de référence, l’absence
du nombre de commandes donne `validation_failed`. Une valeur entière valable
permet de poursuivre jusqu’au blocage `model_unavailable`.

`ArchiveInspector`, l’inspecteur par défaut, bloque ensuite toute version.
[`HostInspector`](../../src-tauri/crates/macro-server/src/deployment/inspector/host.rs)
reçoit les modèles que l’hôte peut appeler et qualifie un premier sous-ensemble
personnel. Sans modèle déclaré, seuls les flux dont tous les appels accessibles
sont qualifiés et indépendants d’un agent peuvent démarrer. Leur plan indique
le dossier en lecture seule et les commandes ou outils autorisés. Le serveur
ne crée aucun adaptateur de modèle pour ces exécutions.

| Besoin | Accepté | Bloqué |
| --- | --- | --- |
| Espace | Personnel | Invité |
| Version | AgSDL 0.5.0 avec un flux et un dossier par exécution | Autre édition, système sans flux, dossier choisi au lancement |
| Agent accessible | Harnais `argentic` | Autre harnais, version ou réglages du harnais imposés, plan, délégation |
| Modèle | Nom exact, ou [modèle par défaut](providers.md#modèle-par-défaut) si la version n’en nomme aucun. Effort pris en charge, si précisé | Nom inconnu, aucun modèle par défaut utilisable, effort non déclaré, destination locale hors du [périmètre](#scripts-et-réseau-local) |
| Permissions | `read-only`, ou [écriture dans le dossier privé](#écriture-dans-le-dossier-privé), sans dossier supplémentaire. Règles limitées aux [outils MCP de lecture](mcp.md) et aux scripts exacts du [périmètre](#scripts-et-réseau-local) | `workspace` seul, `full`, autres règles, relecteur sans outil `ask`, permissions sans préréglage |
| Contenu | Texte intégré, fichier de l’archive ou [skill intégrée](#skills-intégrées) | URI externe, skill externe, absente ou illisible |
| Étapes | Agent, composition, jonction, approbation binaire en entrée, [commande en lecture seule](#étapes-command), [appel MCP distant](mcp.md#appel-par-une-étape) | Autre approbation |
| Connexions | [Service MCP HTTP personnel](mcp.md) déclaré par le propriétaire, ou [serveur MCP intégré](#serveur-mcp-intégré) approuvé, pour un agent | Service non déclaré, outil distant non déclaré en lecture |

Une approbation en entrée exige les capacités d’inventaire, de décision et de
lecture des reçus. Le flux ne doit exiger ni entrée ni message initial. Le titre
doit tenir en entier sur une ligne de moins de 200 caractères. La seule
alternative admise est `yes` pour poursuivre et `no` pour finir sans exécuter
l’agent. Les tests vérifient que le modèle ne reçoit aucun appel avant l’accord
ou après un refus.

Le plan demande alors `models` pour chaque destination et `private_files` en
lecture, ainsi qu’en écriture si l’agent la demande. La publication reste bloquée tant que
l’hôte n’a pas qualifié ces deux capacités. Les déclarations inutilisées par le
flux ne sont pas des besoins.

L’hôte classe lui-même chaque destination. Le catalogue refuse une adresse
publique sans HTTPS, une adresse IP et un nom visiblement local, mais ne résout
aucun nom DNS. Le contrôle de la destination réelle revient à l’appel. L’inspection
ne compile pas la version et ne vérifie pas le type des fichiers de contenu.

### Skills intégrées

Un agent peut sélectionner jusqu’à 32 skills de l’archive, 256 Kio chacune et 1 Mo au total.
La publication vérifie que chaque `SKILL.md` est présent et valide.
[`skills`](../../src-tauri/crates/macro-server/src/deployment/inspector/host/skills.rs)
applique les limites d’Argentic, pour qu’un défaut n’apparaisse pas au premier départ.

L’agent lit la skill et ses fichiers voisins avec l’outil `skill` d’Argentic, dans la copie
immuable de la version. **Une skill n’accorde aucun droit** : le plan contient les mêmes accès
sans elle. `allowed-tools` n’a pas d’effet et un script qu’elle décrit exige sa propre
[règle exacte et son accord](#scripts-et-réseau-local). Une skill du poste ou d’une adresse
externe reste refusée avec `source_dependency` : l’intégrer au système avant de publier.
Argentic limite chaque fichier voisin à 50 Kio et 2 000 lignes.

### Écriture dans le dossier privé

Le préréglage `workspace` autorise aussi le shell et la délégation. La version doit
donc les refuser elle-même pour obtenir la seule écriture :

```json
{
  "preset": "workspace",
  "rules": [
    { "action": "shell", "effect": "deny" },
    { "action": "delegate", "effect": "deny" }
  ]
}
```

Elle peut aussi refuser `network`, et `mcp` si l’agent n’utilise aucun service. Le
même agent peut lire un service en ajoutant une règle par
[outil de lecture](mcp.md#ce-quune-version-peut-demander). Toute autre forme reste bloquée.
[`private_files`](../../src-tauri/crates/macro-server/src/deployment/private_files.rs)
définit cette lecture des permissions et les accès montrés dans le plan.
[`Granted`](../../src-tauri/crates/macro-server/src/deployment/granted.rs) en déduit
le plafond appliqué au départ.

- **Plafond.** Il vient du plan approuvé, jamais de l’archive. Sans agent autorisé à
  écrire, les fichiers restent en lecture seule. Le plafond part toujours de
  `read-only`, qui refuse tout le reste, et n’ajoute que des autorisations exactes :
  l’écriture dans le dossier de l’exécution, chaque outil MCP et chaque script. Dans
  Argentic, un refus l’emporte sur toute exception : partir de `workspace` en
  refusant `mcp` interdirait aussi l’outil approuvé. Les permissions de chaque agent s’appliquent en plus : un agent `read-only` n’écrit pas,
  même à côté d’un agent qui écrit.
- **Plusieurs agents.** Le plafond est commun à l’exécution, et `workspace` laisse un
  agent appeler tout outil de ses services. Si un agent qui écrit partage un service
  avec un agent qui y nomme un autre outil, la version est donc bloquée.
- **Application.** Argentic consulte l’hôte avant chaque écriture. L’hôte relit sa
  politique et vérifie l’identité du dossier. Un accès inconnu dans le plan, un
  plafond différent de celui de la capture ou un espace retiré donne un refus.
- **Isolement.** Les chemins absolus, `..` et les liens symboliques vers le dossier
  d’une autre exécution sont refusés en lecture et en écriture.
- **Limites.** Chaque appel d’outil est limité à 8 Mio. Les
  [plafonds de stockage](#plafonds-et-nettoyage-du-stockage) bornent le dossier
  entier. Argentic demande un accord humain pour les noms sensibles comme `.env` ou
  `*.key`. L’exécution attend alors une réponse ou son arrêt.
  Les fichiers restent sur le serveur, sans parcours de consultation ni de transfert.

Le [test d’écriture](../../src-tauri/crates/macro-server/tests/deployment/private_files.rs)
emploie les outils réels d’Argentic avec un fournisseur simulé. Le
[test MCP](../../src-tauri/crates/macro-server/tests/deployment/mcp.rs) lit un service
et écrit le résultat avec le même agent.

### Plafonds et nettoyage du stockage

Le module [`storage`](../../src-tauri/crates/macro-server/src/deployment/launch/storage.rs)
protège le volume de la machine. Ces valeurs provisoires ne sont pas réglables.

| Plafond | Effet |
| --- | --- |
| 256 Mio ou 10 000 entrées par dossier d’exécution | L’écriture suivante est refusée. L’agent reçoit ce refus et l’exécution continue. Libérer de la place rétablit les écritures. |
| 512 Mio libres sur le volume | Tout nouveau départ est refusé avec `resource_limit`, ainsi que les écritures des exécutions en cours. |

La mesure précède chaque écriture. Des agents qui écrivent en même temps peuvent
donc dépasser chacun le plafond d’une écriture. SQLite, les archives publiées et les
journaux ne sont pas comptés par exécution.

**Nettoyage.** À l’ouverture, puis toutes les cinq minutes, `Launches::purge` retire
les dossiers `run-*` et les copies de versions d’Argentic qu’aucune exécution
enregistrée ne référence, laissés par un départ refusé ou un arrêt brutal. Il attend
la fin du départ en cours et ne suit aucun lien. Une copie est renommée avant sa
suppression : après une coupure, aucun départ ne peut réutiliser une copie incomplète.

Une exécution enregistrée garde son dossier, sa copie et son reçu, même terminée.
Sur un serveur personnel, aucun délai ne l’efface. Deux commandes distinctes agissent
sur une exécution terminée : `archive-run` déplace son dossier et garde l’historique,
[`delete-run`](#supprimer-une-exécution-terminée) efface les deux.

Pour déplacer un seul dossier, arrêter le service de l’espace personnel et lancer
la commande sous son compte Linux, avec le `run_id` de l’inventaire et une
destination absolue encore absente.

```sh
macro-server archive-run --space-id "$id" --root "$root" --run-id "$run_id" --to "$destination"
```

Le répertoire parent de la destination doit appartenir à ce compte, être en
`0700`, hors de la racine et sur le même système de fichiers. Le déplacement
est atomique, sans écrasement. Il ne suit pas les liens du dossier. La commande
refuse les espaces retenus, les dossiers partagés et les exécutions sans date
de fin ou encore détenues par le moteur. Elle conserve l’historique, le chemin
d’origine, la version et le reçu. Les sauvegardes suivantes ne contiennent plus
ce dossier. Le déplacement seul ne libère pas de place sur le volume. Conserver
l’archive séparément et vérifier son contenu avant toute autre intervention.

### Supprimer une exécution terminée

[`delete_run`](../../src-tauri/crates/macro-server/src/recovery/delete.rs) s’exécute
dans les mêmes conditions : service arrêté, compte Linux de l’espace personnel et
`run_id` de l’inventaire. **La suppression est définitive** et ne demande aucune
confirmation supplémentaire.

```sh
macro-server delete-run --space-id "$id" --root "$root" --run-id "$run_id"
```

| Effacé | Conservé |
| --- | --- |
| Entrées, fils, journal du moteur, résultats et questions | Reçus des opérations, dont celui du lancement |
| Dossier de l’exécution, dont la place est libérée | Résultat de l’échéance qui l’a lancée |
| Copie de la version, si aucune autre exécution ne l’utilise | Version publiée, déploiement et horaire |

Renvoyer l’opération de lancement restitue donc le même reçu, sans nouveau départ.
Une opération restée incertaine le reste, car le journal qui aurait pu la confirmer
n’existe plus. Operate affiche ensuite le résultat de l’exécution précédente encore
présente, s’il y en a une.

| Refus | Cause |
| --- | --- |
| `RUN_NOT_FINISHED` | Travail actif, en quarantaine ou encore détenu par le moteur, reçu ou échéance non réglés. Après une coupure, démarrer puis arrêter le service règle les reçus et les échéances. |
| `RUN_NOT_FOUND` | Exécution inconnue ou déjà supprimée |
| `SPACE_ADMISSION_CLOSED` | Espace invité, suspendu, retenu ou lié à un autre compte |

Une exécution coupée pendant un appel, ou mise en quarantaine par une restauration,
reste protégée : rien ne prouve la fin de son travail. Elle ne disparaît qu’avec
l’espace entier.

Les lignes sont effacées dans une seule transaction, puis les fichiers. Après une
coupure entre les deux, répéter la commande ou démarrer le service termine le nettoyage.
La règle d’exécution terminée et l’effacement du journal sont
[communs avec Desktop](../../src-tauri/crates/macro-engine/src/deletion.rs).

**Limites.** Les sauvegardes et les dossiers déplacés par `archive-run` ne sont pas
modifiés. SQLite écrase les lignes effacées, mais d’anciennes versions réécrites par le
moteur peuvent subsister dans ses pages libres jusqu’à leur réutilisation. La commande
n’est pas proposée dans Operate : le contrat Connect n’a pas d’opération de suppression.

### Scripts et réseau local

[`Perimeter`](../../src-tauri/crates/macro-server/src/deployment/perimeter.rs)
ouvre deux besoins d’un espace personnel. Par défaut, il refuse les deux. L’hôte
les qualifie séparément avec `custom_scripts` et `local_network` dans `Qualified`.
Le [service installé](connect.md#capacités-des-agents) exige un accord pour chacun.

| Besoin | Admis après accord | Toujours refusé |
| --- | --- | --- |
| Script | Une commande Bash littérale d’un agent, dans une règle `{"action":"shell","match":"…","effect":"allow"}` sous le préréglage `read-only`, sans caractère invisible. Au plus 16 par agent et 16 Kio chacune | Motif avec `*`, liste de commandes, effet `ask` |
| [Étape `command`](#étapes-command) | Une ligne visible de 16 Kio au plus, approuvée en entier pour cette étape | Écriture dans le dossier, règle shell d’agent, absence de confinement |
| Vérification finale | Un `completionCheck` identique à l’un de ces scripts. Voir [ses règles](#vérification-finale) | Commande absente des règles `shell` de l’agent, agent qui écrit |
| Serveur MCP intégré | Un serveur local de l’archive, lisible en entier et sans secret. Voir [ses règles](#serveur-mcp-intégré) | Programme de la machine, fichier binaire ou illisible, secret, réseau, motif d’outil |
| Réseau local | Le modèle d’un agent, à l’adresse déclarée par l’hôte, en HTTPS ou en HTTP sur la boucle locale | HTTP vers une autre machine, accès réseau d’un agent ou d’un script |

- **Accord.** Chaque script et chaque adresse locale d’un agent reçoit son propre
  `approval_id`. `subject_sha256` est l’empreinte SHA-256 du texte UTF-8 de la
  commande. Une confirmation sans tous les accords donne `forbidden`. Une autre
  publication demande de nouveaux accords.
- **Confinement.** Le script utilise le bac à sable d’Argentic : copie du dossier
  de l’exécution en lecture seule, environnement vidé, aucun réseau. L’inspection
  essaie Bubblewrap, seccomp et Landlock dans le processus du service, à la
  publication et à chaque départ. Si l’essai échoue, le besoin est bloqué.
- **Exécution.** Le plafond de l’hôte contient les seuls scripts du plan en
  vigueur et s’ajoute aux permissions de chaque agent. Il est contrôlé à chaque
  appel. Une adresse déplacée, ou dont la classe change, donne `plan_changed`.
  Une capacité retirée par l’hôte bloque les départs suivants.
- **Nom public.** Un modèle sans accord `local_network` ne reçoit pas sa clé si son
  nom mène à une adresse non publique. Voir les [limites](providers.md#limites).
- **Invités.** L’inspection ignore le périmètre et répond `capability_forbidden`,
  y compris pour un agent atteint par une composition. Le plan et le départ
  refusent aussi un espace invité.

**Consentement lisible.** Desktop retrouve le texte dans la version envoyée.
Il vérifie l’agent et l’empreinte SHA-256 du champ `match` de la règle `shell`,
ou de la commande du `completionCheck`, puis affiche la commande complète. Une commande introuvable ou modifiée empêche
la confirmation. L’adresse de chaque modèle local a sa propre case à cocher.

Les [tests](../../src-tauri/crates/macro-server/tests/deployment/perimeter.rs)
publient, confirment et lancent une vraie archive avec le bac à sable réel. Le
modèle est un serveur HTTP du processus de test, sur la boucle locale.

### Vérification finale

Argentic peut exécuter lui-même une commande avant d’accepter la réponse d’un agent.
Si elle échoue, l’agent reçoit sa sortie et corrige, dans la limite de `maxFailures`.

```json
{
  "permissions": {
    "preset": "read-only",
    "rules": [{ "action": "shell", "match": "grep -q total report.md", "effect": "allow" }]
  },
  "completionCheck": { "command": "grep -q total report.md" }
}
```

- **Accord distinct.** La règle `shell` et la vérification reçoivent chacune un accord,
  pour `agents/<id>` et `agents/<id>/completionCheck`. L’agent peut donc aussi appeler cette
  commande. `choices` et `maxFailures` sont fixés par la version, dont l’empreinte figure
  dans le plan.
- **Qualification au départ.** [`observe_argentic`](../../src-tauri/crates/macro-engine/src/archive.rs)
  transmet à Argentic le dossier de l’exécution et chaque plafond qui s’y appliquera, celui de
  l’hôte et celui du projet. Un seul refus empêche le départ. Desktop utilise le même code.
- **Confinement.** Le même que celui des scripts : copie du dossier en lecture seule, aucun
  réseau. La commande lit les fichiers écrits par les agents précédents, mais n’écrit rien.
- **Limite.** L’agent vérifié ne peut pas écrire : la forme d’[écriture](#écriture-dans-le-dossier-privé)
  refuse tout le shell. Confier la vérification à un agent `read-only` placé après lui.

Le [test](../../src-tauri/crates/macro-server/tests/deployment/perimeter.rs) publie une version
dont la vérification réussit, puis une autre dont la vérification tente d’écrire et échoue.

### Étapes `command`

Sur un serveur personnel Linux x86-64 ou ARM64, le propriétaire approuve
chaque étape `call` avec `command` du flux et des compositions accessibles.
Desktop associe le chemin de l’étape dans le document assemblé (par exemple
`compositions/rapport/steps/lire`) et l’empreinte au texte local complet.
Les espaces comptent. Le serveur refuse les caractères de contrôle et les
caractères invisibles. L’accord couvre le script et ses sous-processus,
sans figer le contenu des fichiers lus.

Argentic teste le confinement à la préparation et avant d’annoncer
`call.command` au moteur. Bubblewrap monte le dossier de l’exécution en
lecture seule sous `/workspace`. Landlock interdit les écritures. La commande
utilise `/bin/sh -c`, avec `PATH=/usr/bin:/bin`, sans réseau ni environnement
de l’hôte. Les témoins de fin des processus restent hors du montage, dans
`data/command-state`. Un échec du confinement interdit tout lancement de secours.

Le plafond reste `read-only`. Seules des autorisations MCP exactes peuvent
s’y ajouter. Les scripts d’agent, y compris les vérifications finales, et les
agents qui écrivent nécessitent un autre flux. Aucun accord de commande
ne donne accès à un outil. Avant le démarrage, Argentic compare les commandes
instanciées à la liste privée `linuxReadOnlyCommands` et aux listes de l’hôte
et du projet. Les deux autorisations sont maintenues jusqu’à la validation
de la transaction, puis vérifiées de nouveau à l’attachement et à chaque appel.
Le projet compare à nouveau l’empreinte du plan actif sous verrou jusqu’au
lancement du processus. Si une publication remplace le plan, une commande
encore en attente échoue avec `CALL_FAILED`, même si son texte est inchangé.

### Serveur MCP intégré

Un agent peut utiliser un serveur MCP local fourni dans l’archive. Il relève de
`custom_scripts` et reçoit un seul accord, pour le composant `mcpServers/<id>`.

- **Contenu approuvé.** Le texte montré contient la commande, puis chaque fichier de
  `mcpFiles` avec sa taille et son contenu entier.
  [`review`](../../src-tauri/crates/macro-engine/src/review.rs) le construit pour Desktop et
  pour le serveur. `subject_sha256` en est l’empreinte. Tout changement demande un nouvel accord.
- **Commande.** Un fichier exécutable de l’archive avec un interpréteur absolu, ou `sh` suivi
  d’un script de l’archive.
- **Outils.** Chaque agent nomme ses outils exacts avec `allow` ou `ask`. Un autre outil
  proposé par le serveur n’est jamais appelé.
- **Confinement.** Bac à sable d’Argentic avec Landlock : dossier de l’exécution en lecture
  seule, aucun réseau, écritures dans un `/tmp` privé effacé avec la session. L’essai du bac à
  sable est refait à la publication et à chaque départ.
- **Refus.** Un texte de plus de 64 Kio ou un caractère autre que l’ASCII, une lettre ou un
  chiffre bloque la publication. Un serveur compilé ou groupé en un gros fichier est donc
  exclu. Un secret requis bloque aussi.
- **Limite de l’accord.** Il ne couvre pas les fichiers que d’autres agents écrivent dans le
  dossier de l’exécution et que le serveur choisirait d’interpréter. Le confinement s’applique alors.
- **Architecture.** Linux ARM64 et x86-64. Les appels directs vers ce serveur restent refusés.

### Catalogue des fournisseurs personnels

Voir aussi le [raccord au coffre et ses limites](providers.md).

[`ProviderCatalog`](../../src-tauri/crates/macro-server/src/connections/providers.rs)
construit ce catalogue pour un espace propriétaire. Il reçoit les fournisseurs
déclarés par l’hôte (`ProviderDeclaration`) et lit les connexions de classe
`model` dans SQLite et le coffre. Il ne conserve aucun secret et n’écrit rien.

- **Liaison.** `ProviderDeclaration::binding_sha256` dépend du fournisseur et de
  la destination. Le parcours de connexion doit créer la connexion avec cette
  valeur. Une autre destination demande donc une nouvelle connexion.
- **Ouverture.** Un fournisseur est retenu si sa connexion est active, si sa
  liaison correspond et si son secret se déchiffre. Sinon, ses modèles restent
  indisponibles. Une panne de SQLite ou du coffre est une erreur. Deux
  fournisseurs ne partagent ni connexion, ni identifiant, ni nom de modèle.
- **Départ.** `recheck` compare, dans la transaction du départ, le modèle
  approuvé, la déclaration actuelle et la connexion. Après le commit, le fournisseur doit
  utiliser `SpaceStore::read_secret` pour contrôler de nouveau la génération
  avant de récupérer la clé.
- **Invité.** L’ouverture est refusée avant toute lecture. L’appelant transmet le
  `Kind` de la politique de l’hôte, jamais celui d’une requête.

| Changement pendant la préparation du départ | Refus |
| --- | --- |
| Fournisseur, destination, modèle, effort ou modèle par défaut utilisé | `plan_changed` |
| Connexion révoquée, absente ou sans secret | `CONNECTION_REAUTH_REQUIRED` |
| Clé remplacée depuis l’ouverture du catalogue | `GENERATION_CONFLICT`. Rouvrir le catalogue. |

Le lanceur ouvre un catalogue pour chaque nouveau départ personnel à partir des
déclarations de `ModelAccess`. Il reprend le nom et l’effort de chaque agent dans
l’archive vérifiée. Il compare le résultat au plan approuvé puis relit les
déclarations et la génération des connexions dans la transaction du moteur.
Une révocation pendant la préparation annule le départ avant tout appel au modèle.

Le test de lancement utilise un coffre réel avec une clé fictive et un
fournisseur HTTP simulé. Sur la branche d’intégration locale,
[`PersonalModels`](providers.md) transmet à Argentic une source de clés
limitée aux modèles approuvés. Les [réglages de Desktop](providers-setup.md)
permettent de configurer ces connexions sans redémarrage. La révision d’Argentic nécessaire à ce parcours
n’est pas publiée.

## Démarrage personnel depuis une version publiée

[`Launches`](../../src-tauri/crates/macro-server/src/deployment/launch.rs)
relit l’archive et ses réglages dans la bibliothèque de l’espace, vérifie leurs
empreintes et compare les besoins au plan approuvé. Le binaire Linux initialise
le lecteur de fichiers d’Argentic avant de traiter les commandes.

L’appelant doit vérifier le droit de lancement. Dans la transaction de démarrage,
le moteur contrôle la politique, le compte, la révision, le mandat, la validité
des droits et la disponibilité du déploiement. Une même opération retrouve son
exécution après redémarrage. Une exécution interrompue reste interrompue.

Pour [le lancement par Connect](../../contracts/macro-pilot/v2/macro-server/contract.md#lancement-manuel),
`SpaceLaunches` partage le moteur des horaires. Le relais autorise le départ
après la préparation. La transaction contrôle à nouveau les droits et la
validité de cette autorisation. Un déploiement occupé renvoie
`deployment_busy` avec l’identifiant du travail en cours s’il est connu.
Les démarrages sont sérialisés dans un espace. Un relais lent peut donc
retarder une échéance.

Le [test de lancement](../../src-tauri/crates/macro-server/tests/deployment/launch.rs)
publie une version, rouvre le stockage et vérifie le verdict du moteur. Il simule
le fournisseur HTTP et la propriété des fichiers de politique. La publication
seule ne déclenche aucun travail.

Le [producteur résident](../../src-tauri/crates/macro-server/src/connect/producer/resident.rs)
lance le planificateur après la synchronisation initiale des révocations. Si
Connect est inaccessible dès le départ, les mandats locaux restent utilisables
jusqu’à leur expiration. Un refus ou une synchronisation incomplète bloque le
démarrage. Le test hors ligne vérifie un départ unique puis l’arrêt de la boucle.

[`PersonalSpace`](connect.md#reprise-dun-espace-personnel) construit l’adaptateur
`ModelAccess` et appelle cette boucle dans le service installé. La boucle renouvelle les mandats. Le contrôle distinct des droits de
l’espace bloque encore les départs après 24 heures sans nouvelle validation.
[Connect local](../../services/macro-connect/README.md#statut-du-compte-sans-desktop)
fournit cette preuve lors du renouvellement d’un mandat si une source authentifiée
confirme le statut actif du compte. La recette utilise une source simulée.

À l’arrêt de la boucle, `Launches::shutdown` attend que les départs admis
soient enregistrés puis appelle `prepare_shutdown` sur les exécutions de
cette instance. Le test arrête un appel HTTP en cours auprès du fournisseur
simulé, vérifie le verdict `cancelled` et relit le même reçu avant et après
redémarrage sans nouvel appel.

### Reprise d’un arrêt

Si le moteur a enregistré une demande d’arrêt avant la coupure, le serveur
rapproche le reçu de cette demande avec le journal du moteur. Il ne soumet
aucun nouvel arrêt. Pour confirmer la fin, il exige un verdict, la fin de
tous les travaux physiques et l’absence d’effet incertain pour cette exécution.
Une mise en quarantaine ou une attestation manuelle ne vaut pas confirmation
du moteur.

Les [tests de reprise](../../src-tauri/crates/macro-server/tests/deployment/control.rs)
partent d’un arrêt réel avec un fournisseur simulé. Ils empêchent l’écriture
du reçu final, puis simulent les états dégradés dans SQLite. Après réouverture,
un reçu sans preuve suffisante reste `unknown`. Si le moteur apporte ensuite
la preuve manquante, une nouvelle lecture peut confirmer la même opération.

### Création d’un horaire

`Launches::schedule` crée un horaire pour la révision en vigueur d’un déploiement
personnel. L’appelant local a déjà vérifié le droit de l’auteur à gérer les horaires,
comme pour `LaunchRequest`. Aucune commande n’y accède. La
[demande distante](#création-dun-horaire-par-connect) suit les mêmes contrôles.

`ScheduleRequest` contient l’opération, l’auteur, le déploiement, la révision attendue
et un `TimingInput` : premier départ, fuseau IANA et répétition.

- **Une seule transaction.** Le rejeu, la politique, le compte, la retenue, la
  révision, le mandat, la validité des droits, l’horaire et le reçu partagent une
  transaction `BEGIN IMMEDIATE`. Un refus ou une panne n’écrit ni horaire ni reçu.
  Seule la plus grande heure observée est conservée.
- **Rejeu.** La même opération rend le même `schedule_id`, même après le premier
  départ, un redémarrage ou la suppression de l’horaire. Un autre auteur, contenu ou
  type d’opération donne `operation_conflict`.
- **Départs.** La création ne lance rien et ne vérifie ni les modèles, ni les
  connexions, ni les fichiers de la version. Chaque départ effectue ces contrôles.
- **Mise à jour.** La confirmation d’une nouvelle version y rattache l’horaire
  existant. Un déploiement peut avoir plusieurs horaires.

| Motif de refus | Code |
| --- | --- |
| Déploiement absent ou retiré | `not_found` |
| Déploiement suspendu | `deployment_suspended` |
| Autre révision en vigueur | `stale_revision` |
| Révision enregistrée altérée | `integrity_failed` |
| Espace invité | `capability_unavailable` |
| Politique fermée ou espace retenu | `SPACE_ADMISSION_CLOSED` |
| Compte différent de la politique | `SPACE_IDENTITY_MISMATCH` |
| Droits validés depuis 24 heures ou plus | `rights_expired` |
| Mandat ou horloge | Codes du [planificateur](#planificateur) |
| Premier départ passé ou invalide | `INVALID_SCHEDULE_DATE` |
| Fuseau autre qu’un nom IANA | `INVALID_SCHEDULE_TIME_ZONE` |
| Intervalle ou jours invalides | `INVALID_SCHEDULE_INTERVAL`, `INVALID_SCHEDULE_WEEKDAYS` |

### Création d’un horaire par Connect

`Launches::handle_schedule` applique `schedule.create` du
[contrat Macro Server](../../contracts/macro-pilot/v2/macro-server/contract.md#horaires).
En production, aucun hôte n’injecte encore le service `SpaceSchedules`
ni n’active la capacité `macro-server-schedules-1`.

- **Capacité.** Le producteur l’annonce si l’hôte l’active, si `with_schedules` a
  reçu le service de la même association et si l’espace est personnel. Un espace
  invité répond `capability_unavailable`, même avec un service.
- **Autorisation tardive.** Le relais confirme l’appareil juste avant l’écriture.
  La transaction relit ensuite l’association, les droits, le rejeu et l’heure
  limite, puis applique les contrôles d’une commande locale. Un changement pendant
  l’attente annule la création.
- **Reçu.** Le reçu Connect remplace celui de la commande locale dans la même
  transaction. Une répétition le rend sans consulter le relais, même après un
  redémarrage, le premier départ ou la suppression de l’horaire. `operation.read`
  le retrouve aussi. Un identifiant déjà pris par une commande locale, une
  publication ou un changement de droits donne `operation_conflict`.
- **Refus.** Aucun reçu n’est écrit et l’opération peut resservir. Une panne de
  stockage ou une admission fermée donne `unavailable`. Les motifs absents du
  contrat deviennent `validation_failed`.

Les tests rejouent les exemples de `fixtures/schedule` et appliquent les scénarios
`inspectSchedule` à la base réelle. Le relais y est simulé. Le
[test HTTPS local](connect.md#vérification) utilise aussi le client Operate,
le producteur et le planificateur pour vérifier la perte du reçu et une
révocation avant le premier départ.

### Suspendre, réactiver et effacer l’horaire

`Launches::handle_schedule` reçoit aussi `deployment.suspend`, `deployment.resume` et
`schedule.clear`, avec la même autorisation tardive, le même rejeu et les mêmes
reçus. Le [module `lifecycle`](../../src-tauri/crates/macro-server/src/deployment/launch/lifecycle.rs)
applique l’effet. Le producteur annonce `macro-server-lifecycle-1` si l’hôte l’active
et si `with_schedules` a reçu le service.

- **Suspension.** `server_deployments.state` passe à `suspended`. Le lanceur et le
  planificateur lisaient déjà cet état. Une mise à jour le conserve.
- **Reprise.** La version installée est relue avant l’autorisation du relais. La
  transaction applique ensuite les contrôles d’un départ, sauf l’occupation, puis
  marque comme refusées les échéances atteintes.
- **Effacement.** Les lignes de l’horaire disparaissent. `server_departures` et
  `server_runs` gardent les résultats.

### Départs programmés

`Launches::planner` fournit le `Planner` de l’espace, avec l’horloge, la base et la
politique des lancements. L’appelant ouvre `Launches`, crée un seul planificateur
par processus, puis le fait tourner avec `Planner::run` jusqu’à l’arrêt.

- **Même transaction.** Le lanceur vérifie la réservation, le mandat et
  l’occupation avec `authorize_departure`, puis les droits, les connexions et la
  politique. Il crée l’exécution et la lie à l’échéance avant le commit d’Argentic.
- **Identité.** L’échéance tient lieu d’opération. `server_runs.operation_id` reste
  vide et le résultat se lit dans `server_departures`.
- **Refus.** Un départ réservé puis refusé devient `failed` avec son motif. Il
  n’est pas retenté, même si la cause disparaît aussitôt. Si l’espace est retenu
  entre-temps, la réservation devient `interrupted` une fois l’espace libéré.
- **Fin des exécutions.** Le planificateur l’enregistre à chaque passage.
  `settle_runs` reste utile sans planificateur.
- **Arrêt après le commit.** L’exécution liée donne `started` au redémarrage. Elle
  est interrompue et n’est jamais relancée. Il en va de même si l’hôte ferme
  l’admission juste après le commit : `started` atteste la création de
  l’exécution, pas sa réussite.

| Motif ajouté par le lanceur | Code |
| --- | --- |
| Droits validés depuis 24 heures ou plus | `rights_expired` |
| Révision remplacée pendant la préparation | `stale_revision` |
| Horaire supprimé pendant la préparation | `SCHEDULE_CANCELLED` |
| Admission fermée par l’hôte | `SPACE_ADMISSION_CLOSED` |
| Compte différent | `SPACE_IDENTITY_MISMATCH` |
| Fournisseur ou connexion | Codes du [catalogue](#catalogue-des-fournisseurs-personnels) |

Les tests couvrent 8 h à Paris sur un processus en UTC, de part et d’autre du
changement d’heure, avec une exécution Argentic réelle par jour et un fournisseur
simulé. Ils créent leurs horaires avec `Launches::schedule`.

## Planificateur

Le module [`schedule`](../../src-tauri/crates/macro-engine/src/schedule/mod.rs)
décide des départs d’un espace sans dépendre de Tauri ni de SQLite. L’hôte fournit
trois services à `Planner`.

| Service | Responsabilité |
| --- | --- |
| `Clock` | Heure courante. `SystemClock` lit celle de la machine. |
| `ScheduleStore` | Horaires, mandats, réservations et résultats dans une transaction exclusive (**C3**). |
| `DepartureLauncher` | Admission d’une exécution, sans attendre sa fin (**C1**). |

- **Réservation.** Un passage lit l’heure, enregistre la plus grande observée,
  contrôle le mandat, puis réserve ou refuse chaque échéance dans la même
  transaction. Une échéance traitée n’est jamais relancée.
- **Admission.** La transaction qui crée l’exécution appelle `authorize_departure`,
  puis lie l’exécution à la réservation. Une révocation, une expiration, une
  suspension ou une mise à jour survenue pendant la préparation annule le départ,
  tout comme une exécution déjà liée. Le lanceur transmet l’`ObservedClock` reçue.
  Elle garde l’heure lue malgré l’annulation de la transaction, et le règlement
  qui suit l’enregistre.
- **Fuseau.** `Timing` conserve le nom IANA et l’heure locale convenue. Une ligne
  Desktop sans fuseau est refusée. La base IANA est incluse dans le binaire et
  évolue avec lui.
- **Retard.** Une échéance antérieure au démarrage du planificateur, ou réservée
  plus de 60 secondes après l’heure prévue, est manquée. Des échéances manquées
  consécutives forment un seul enregistrement avec la première et la dernière date.
- **Reprise.** Une réservation sans résultat devient `Started` si une exécution
  lui est liée, sinon `Interrupted`.

| Motif | Code |
| --- | --- |
| Déploiement suspendu | `deployment_suspended` |
| Serveur arrêté ou en veille | `schedule_missed` |
| Déploiement encore actif | `deployment_busy` |
| Espace invité déjà occupé | `space_busy` |
| Mandat | `mandate_missing`, `mandate_invalid`, `mandate_scope`, `mandate_revoked`, `mandate_expired`, `clock_untrusted` |

Si l’horloge a avancé par erreur puis été corrigée, les départs restent refusés
jusqu’à ce qu’elle rattrape la plus grande heure enregistrée. `TickReport` signale
cet état avec `clock_untrusted`.

## Responsabilités après l’extraction

- [Desktop](../../src-tauri/src/architect_launch/start.rs) garde la lecture de la
  bibliothèque, les consentements, la validation du dossier choisi et le
  rattachement aux tables locales. L’identité `desktop-local` reste privée.
  `DesktopHost` fournit le contexte et les notifications via `EngineHost`.
- [Le moteur commun](../../src-tauri/crates/macro-engine/src/start.rs) vérifie
  la source et appelle l’admission de l’hôte dans la transaction Argentic.
  La [référence](reference.md) utilise sa propre préparation synthétique.
- Le serveur vérifie le catalogue de l’espace et applique les permissions du plan. `ArchiveActionPolicy030`
  et `web_fetch` restent dans Desktop. Le serveur ne doit
  hériter ni des variables de profil ni du trousseau du poste.
- Le [client MCP personnel](../../src-tauri/crates/macro-server/src/connections/mcp.rs)
  lit la liste des outils par HTTPS avec un secret du coffre. Il compare le serveur
  et la destination au plan, vérifie la connexion avant et après résolution DNS,
  puis utilise les adresses publiques retenues sans redirection ni proxy.
  Les essais utilisent un service HTTPS temporaire. Une version publiée peut
  appeler les [outils déclarés en lecture](mcp.md) avec le transport d’Argentic.
  Un agent ou une étape peut appeler ces outils. Les autres outils restent refusés.
- Le [stockage SQLite du planificateur](../../src-tauri/crates/macro-server/src/schedule.rs)
  conserve les échéances et vérifie le mandat et l’occupation de l’espace à la
  réservation puis dans la transaction de départ. [`Launches`](#départs-programmés)
  y admet les départs et [crée les horaires](#création-dun-horaire). Le service personnel démarre le planificateur
  et expose la création d’horaires au producteur. Desktop conserve sa boucle Tauri, son
  fuseau local et ses règles de rattrapage.

## Limites et points à confirmer

- Le [contrat des espaces](spaces.md) définit les identités serveur, les
  permissions, le verrou et le coffre.
- `PrivateRoot` contrôle un chemin à un instant donné. Il ne confine ni les
  agents ni les sous-processus et ne remplace pas l’isolation Linux.
- `EngineHost` ne couvre pas les secrets MCP, fournis séparément au contexte du
  moteur par `RunMcp`, ni encore le catalogue de versions
  ni l’horloge, fournie séparément au planificateur.
- La CI native teste les deux paquets séparément de Desktop.
