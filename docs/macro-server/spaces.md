# Contrat des espaces de Macro Server

**Livrable F2, version 1.** Ce contrat précise pour F1, C2 et C3 le
[cahier des charges](../macro-server.md) et le
[plan de réalisation](../macro-server-implementation-plan.md). Le verrou, la base et le coffre d’un
espace sont [réalisés par C3](#réalisation-c3). Le [module hôte](../../src-tauri/crates/macro-server/src/host/mod.rs) gère
`host.db`, les invitations et les politiques. Il agit sur la machine par
[`UbuntuSystem`](#opérations-sur-ubuntu), testé avec des outils simulés et en [VM Ubuntu](installation.md#recette-de-la-mise-à-jour-en-activité).
La commande `space` contrôle la politique avant d’ouvrir le stockage. La commande
[`host`](installation.md#service-de-lhôte) sert le socket local. Le [lanceur personnel](engine.md#démarrage-personnel-depuis-une-version-publiée)
contrôle l’admission pendant la transaction de départ. Le service installé
traite les départs manuels et les échéances. Les schémas SQL ont été [essayés](#preuves-et-limites) sur des
données synthétiques. Les messages échangés avec Connect relèvent de F3.

[Identités](#identités) · [Processus](#processus-et-privilèges) ·
[Racine privée](#racine-privée) · [Cycle de vie](#cycle-de-vie) ·
[Stockage](#stockage) · [Coffre](#coffre) · [Interfaces](#interfaces-par-mission) · [Réalisation](#réalisation-c3) ·
[Scénarios](#scénarios-vérifiables) · [Preuves et limites](#preuves-et-limites)

## Décisions

1. Un espace correspond à un processus, un compte Linux, une racine, une base
   `macro.db`, un coffre et une instance Connect. Aucun de ces éléments n’est
   partagé, même entre les espaces d’une même machine.
2. Un service racine sans réseau crée et retire les espaces. Il ne lit pas leur
   contenu. Lui seul détient l’identité de la machine.
3. L’identité et la racine sont fournies explicitement au processus. Elles ne
   sont jamais déduites de `HOME`, du répertoire courant ou de l’environnement.
4. L’état d’autorisation d’un espace vit hors de sa racine. Restaurer un espace
   ne peut donc pas annuler son retrait.
5. Une valeur secrète n’entre jamais dans SQLite. En cas de doute entre SQLite
   et le coffre, la connexion est bloquée.

Le processus par espace découle aussi du code. Le
[coffre](../../src-tauri/src/secrets/store.rs), sa
[politique](../../src-tauri/src/secrets/policy.rs), la
[configuration](../../src-tauri/src/config/mod.rs) et la
[garde du profil privé](../../src-tauri/src/fs/private_profile.rs) reposent sur
des singletons de processus. La garde refuse déjà une seconde installation.

## Identités

| Identité | Forme et origine | Portée |
| --- | --- | --- |
| `SpaceId` | 26 caractères `[a-z2-7]` tirés indépendamment d’une source cryptographique (130 bits) | Créé par le service de l’hôte, stable jusqu’à la purge, jamais réutilisé. |
| `MachineId` | UUID v4 et clé de signature Ed25519 | Une installation. Sert à l’autorisation d’inviter, jamais à accéder à un espace. |
| Instance Connect | `instance_id` attribué par le relais et `instance_key` générée dans l’espace | Un seul espace et un seul compte. |
| Compte | Couple `(relay_origin, account_id)` | Jamais un nom affiché. |
| Compte Linux | `ms-<SpaceId>` (29 caractères) et UID enregistré | Un espace. L’UID n’est pas réattribué par Macro Server. |

`SpaceId` est **opaque** : ne pas le décoder, ne pas y chercher un compte, une
date ou un rôle. Exemple : `k3v7q2mzt5xw4hbn6rjc2ydfap`. Sa connaissance n’accorde
aucun droit. Il peut figurer dans un journal commun, un nom d’unité ou `/etc/passwd`.
Dans ce document, le `SpaceId` du serveur est le type strict `ServerSpaceId`.
C2 valide ses 26 caractères avant toute utilisation par Linux et fournit une
conversion vers le [`SpaceId` du moteur](engine.md). Le format plus large du
moteur ne suffit jamais pour nommer un dossier ou un compte. Le serveur
distingue `ServerSpaceId`, `MachineId` et l’identifiant attribué par Connect.

Le fichier `.agsdl-machine-id` lu par
[`machine_id`](../../src-tauri/src/architect_launch.rs) lie aujourd’hui les accords
de lancement à une racine de configuration. **Ce n’est pas un `MachineId`.**
Chaque espace garde le sien. Il n’est ni publié ni restauré, ce qui invalide les
accords locaux après une restauration.

L’association au relais suit le [transport existant](../macro-pilot/native-transport.md#instance-desktop-et-association-explicite).
Le compte est immuable. Si la clé d’instance est perdue, l’ancienne instance est
révoquée avant d’en associer une nouvelle au même espace. Deux instances ne sont
jamais actives ensemble.

## Processus et privilèges

| Processus | Identité et réseau | Peut | Ne peut pas |
| --- | --- | --- | --- |
| `macro-server host` | `root`, `PrivateNetwork=yes`, une instance | Créer, activer, suspendre, retirer et purger. Signer une preuve de machine. | Ouvrir la base d’un espace, exécuter un agent, joindre Connect ou un fournisseur. |
| `macro-server space` | `ms-<SpaceId>`, réseau sortant, une instance par espace | Exécuter le moteur, le planificateur et Connect pour son espace. | Gérer un compte Linux, démarrer une unité, lire un autre espace. |
| Outil ou script | Même UID, dans le bac à sable Argentic | Accéder au dossier d’exécution et aux montages accordés. | Voir la racine de l’espace, `/run`, les identifiants systemd ou les autres processus. |

L’UID isole les espaces entre eux. **Il n’isole pas un outil de son propre
espace** : cette frontière repose sur Bubblewrap, seccomp et Landlock dans Argentic.
Sans qualification au démarrage, les outils qui exigent ce confinement sont refusés.
Les outils de fichiers exécutés dans le processus gardent en plus la garde du
profil privé. Le processus se déclare non traçable (`PR_SET_DUMPABLE=0`).

### Commandes locales vers l’hôte

Le point d’écoute est `/run/macro-server/host.sock`, ouvert par systemd. Le
[gestionnaire d’association](../../src-tauri/crates/macro-server/src/host/local.rs)
traite une connexion Unix déjà acceptée. Il identifie l’appelant par
`SO_PEERCRED`, puis retrouve l’espace par UID. Un message est une ligne JSON de
64 Kio au plus, à champs fermés : `{"v":1,"op":…,"operationId":…,…}`. Aucun champ
n’accepte de chemin, d’UID, d’unité ou de commande. Le tableau donne les droits prévus.
Pour `space.retire`, le socket n’accepte que le
[retrait d’un compte supprimé](#effacer-les-données-dun-compte-supprimé) par son propre espace.

| Opération | Espace propriétaire | Espace invité | `root` local |
| --- | --- | --- | --- |
| `space.self`, `space.bind`, `space.replace` | Oui, pour lui-même | Oui, pour lui-même | Non |
| `invitation.create`, `.cancel`, `.accept`, `.list` | Oui, si la machine est autorisée | Non | `.cancel`, `.list` |
| `space.retire` | Invités et lui-même | Lui-même | Oui |
| `space.suspend`, `space.resume` | Invités | Non | Oui |
| `machine.sign` | Première association seulement | Non | Non |
| `machine.signReplacement`, `space.replacementChallenge` | Propriétaire actif uniquement | Non | Non |

L’origine du relais vient
de la configuration de l’hôte.
Une connexion transporte une demande et une réponse. Le délai de trois secondes
sur chaque lecture et écriture ne s’applique pas à la transaction de liaison.
Une réussite renvoie `v`, `operationId` et `result`, un refus renvoie `v` et
`code`. Les autres commandes restent à raccorder. Le
[service d’écoute](installation.md#service-de-lhôte) limite les connexions par UID
et ajoute le refus `HOST_BUSY`. Un espace doit s’être déclaré prêt auprès de systemd
avant sa première demande.

`space.replace` remplace une [instance révoquée](#remplacer-une-instance-révoquée) :

```json
{"v":1,"op":"space.replace","operationId":"…","accountId":"…","instanceId":"…","proof":"…"}
```

- `instanceId` est la nouvelle instance. `proof` contient les octets de la preuve du
  relais, en base64url sans remplissage. L’hôte les remet tels quels à
  `RelayVerifier`. Le résultat est celui de `space.bind`.
- La demande est distincte de `space.bind`, dont les champs ne changent pas. Une preuve
  absente, vide ou mal encodée donne `INVALID_REQUEST`, sans devenir une liaison
  ordinaire. `space.bind` refuse aussi un champ `proof`, au lieu de l’ignorer.
- Aucun champ ne nomme l’ancienne instance, l’espace ou la machine : l’hôte les
  prend dans `host.db`. Une preuve qui ne les atteste pas donne `PROOF_REFUSED`.
- Un espace jamais associé, un autre compte ou une instance déjà utilisée sur la
  machine donnent `SPACE_IDENTITY_MISMATCH`.
- Répéter la demande après une réponse perdue renvoie le même résultat. L’instance est
  déjà enregistrée : la preuve n’est pas revérifiée et rien ne change. Une réussite
  indique donc l’instance enregistrée, pas la validité de la preuve renvoyée.

`invitation.accept` transmet l’acceptation vérifiée par le relais. Sa preuve est
à définir en I2. L’hôte revérifie dans `host.db` le compte, l’échéance et
l’autorisation de la machine. Une réponse ne contient jamais de titre, d’entrée,
de résultat ou de secret d’un espace.

### Unité systemd

C2 possède l’unité définitive. Elle doit conserver ces propriétés :

```ini
[Unit]
AssertPathExists=/var/lib/macro-server/policy/%i.json
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=notify
User=ms-%i
Group=ms-%i
UMask=0077
ExecStart=/usr/lib/macro-server/macro-server space --space-id %i --root /var/lib/macro-server/spaces/%i
LoadCredentialEncrypted=space-kek:/var/lib/macro-server/keys/%i.cred
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/var/lib/macro-server/spaces/%i
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
Delegate=cpu memory pids
DelegateSubgroup=host
KillMode=control-group
TimeoutStopSec=60
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=73 78

[Install]
WantedBy=multi-user.target
```

- `RestrictNamespaces=yes` empêche Bubblewrap de démarrer. `AF_NETLINK` lui est
  nécessaire. Un filtre limité à `@system-service` le bloque également.
- Utiliser le gestionnaire **système** avec un compte non privilégié dans
  `User=`. Dans une unité utilisateur, des protections comme `PrivateTmp=yes`
  peuvent [activer implicitement `PrivateUsers=`](https://manpages.ubuntu.com/manpages/noble/man5/systemd.exec.5.html#SANDBOXING).
  Sur Ubuntu 24.04, la création de l’espace de noms suivant par Bubblewrap
  peut alors être refusée. Vérifier la [recette sous systemd](recette-parcours-personnel.md#exécuter-une-commande-sous-systemd)
  avant de conclure à un défaut du plan ou des droits de la tâche.
- `Delegate` et `DelegateSubgroup` servent aux limites par travail d’Argentic. C2
  fixe aussi `MemoryMax`, `TasksMax` et `CPUQuota` par espace. Le service applique
  lui-même les [plafonds de stockage](engine.md#plafonds-et-nettoyage-du-stockage).
- Un espace invité interdit en plus la boucle locale, les réseaux privés, partagés
  et de lien local, en IPv4 et IPv6, avec `IPAddressDeny`. La résolution DNS
  passe par le socket Unix de `systemd-resolved`, sans exception IP.
  Un espace propriétaire applique les destinations autorisées dans l’application,
  car ce filtre bloquerait aussi le relais local d’Argentic.
- Le code `73` indique une racine déjà verrouillée. Le code `78` signale une
  identité, une racine, une clé ou une base invalide, ou un refus de la politique.
  Ces codes empêchent tout redémarrage automatique. Le code `74` permet une
  nouvelle tentative après un échec de stockage potentiellement passager.

### Opérations sur Ubuntu

[`UbuntuSystem`](../../src-tauri/crates/macro-server/src/host/ubuntu.rs) réalise le
trait `System` avec les outils du paquet, appelés par chemin absolu
avec un environnement vidé. Les sondes réseau et le retrait des règles
s’exécutent dans des unités transitoires avec des scripts Bash prédéfinis. Chaque opération se répète après un arrêt.

- **Compte.** Mêmes options que `macro-server-setup`. Un nom, un numéro, un dossier ou
  un shell inattendu est refusé avant toute modification.
- **Clé.** Elle passe à `systemd-creds` par un tube, puis est relue et comparée.
- **Départ.** L’unité du propriétaire est activée après son démarrage réussi.
  L’hôte désactive le démarrage automatique des unités invitées. Après un
  redémarrage, seul `Host::resume` doit les relancer après contrôle du filtrage.
- **Réseau d’un invité.** Avant le départ, l’hôte écrit
  `/etc/systemd/system/macro-server@<SpaceId>.service.d/50-guest-network.conf`. Il
  vérifie les limites chargées par systemd et refuse les exceptions
  `IPAddressAllow` de l’unité et de ses tranches parentes, racine comprise.
  Avant chaque lancement par l’hôte, une unité éphémère sans privilège lit
  les adresses de la machine avec `ip -j address show`. L’hôte, qui possède
  son propre espace de noms réseau, ajoute les adresses encore absentes du
  filtre aux interdictions. Une erreur de lecture empêche le démarrage.
  Une fois par processus hôte, une autre unité teste sous le compte invité
  le refus des envois locaux et la résolution du nom synthétique
  `_localdnsstub`. Tout échec entraîne l’arrêt et la désactivation de l’unité invitée.
- **Adresses ajoutées à chaud.** Le même fichier charge avec `ExecStartPre=+` une
  table nftables `inet macro_server_<SpaceId>` propre à l’invité. Pour son UID
  seulement, elle rejette les paquets routés vers `lo` et ceux dont la destination
  est de type `local`, `broadcast`, `anycast` ou `multicast` (`fib daddr type`). Le
  noyau cherche ce type dans ses routes à chaque paquet, donc une adresse ajoutée
  est couverte sans relire l’inventaire. Deux chaînes de sortie contrôlent la
  destination avant et après une éventuelle traduction d’adresse.
  - systemd recharge la table avant chaque départ, y compris ses propres
    redémarrages. Si `nft` manque ou échoue, l’invité ne démarre pas.
  - L’hôte vérifie que systemd a chargé cette commande. Une fois par processus
    hôte, il teste les règles sous le compte invité, sans `IPAddressDeny`.
  - `PartOf=nftables.service` arrête ou redémarre l’invité avec ce service, qui
    vide toutes les règles en s’arrêtant.
  - Le retrait du compte supprime la table. Les autres tables, la résolution de
    noms et l’espace du propriétaire ne changent pas.
- **Prérequis des invités sur Ubuntu 24.04.** Il faut `iproute2`, `nftables`, `systemd-resolved`
  actif et [libnss-resolve](https://manpages.ubuntu.com/manpages/noble/en/man8/nss-resolve.8.html)
  avec `resolve` dans la ligne `hosts` de `/etc/nsswitch.conf`. Le paquet Macro
  ne change pas la résolution de noms de l’hôte. L’usage personnel ne dépend
  ni de ce réglage ni de `nftables`, dont le service peut rester désactivé.
- **Arrêt.** L’unité est désactivée et arrêtée. Les processus restants sont tués.
  L’opération réussit seulement si le groupe de contrôle est vide.

**Limites**

- `root` peut retirer la table pendant le fonctionnement, par exemple avec
  `nft flush ruleset`, ou en démarrant ou en rechargeant `nftables.service`, dont
  la configuration par défaut vide les règles. Il reste alors `IPAddressDeny` avec
  les adresses relevées au départ, jusqu’au prochain départ de l’unité. Une adresse
  ajoutée à chaud n’est plus couverte pendant ce temps.
- Une adresse publique redirigée vers la machine par un équipement externe n’est
  pas reconnue comme locale.
- La [recette en VM](installation.md#recette-de-la-mise-à-jour-en-activité)
  couvre l’ajout à chaud d’adresses IPv4 et IPv6 sur l’interface locale,
  puis la réinstallation des règles lors d’un redémarrage automatique.
- L’unité de `macro-server host` peut écrire dans tout `/etc`, car `useradd` y
  remplace des fichiers et l’hôte y pose les limites des invités.

## Racine privée

```text
/var/lib/macro-server/            root  0711
├── host/                         root  0700  host.db, clé de machine
├── keys/<SpaceId>.cred           root  0600  clé du coffre chiffrée par systemd
├── policy/<SpaceId>.json         root:ms-<SpaceId>  0640, dossier 0711
└── spaces/                       root  0711
    └── <SpaceId>/                ms-<SpaceId>  0700
        ├── space.lock            verrou, jamais supprimé ni remplacé
        ├── data/                 macro.db, versions, dossiers d’exécution
        ├── config/               configuration et copies AgSDL retenues
        ├── vault/                model.json, mcp.json
        ├── connect/              identity.json
        ├── staging/              réceptions temporaires
        └── logs/
```

Les dossiers sont en `0700` et les fichiers en `0600`, avec les primitives de
[`fs::profile`](../../src-tauri/src/fs/profile.rs). `data/` et `config/`
correspondent aux deux racines déjà attendues par le moteur. Les clés de propriété
des [ressources de lancement](../../src-tauri/src/architect_launch/resources.rs)
dépendent du chemin de la base. Le chemin d’un espace ne change donc pas.

Au démarrage, dans cet ordre :

1. Valider `--space-id` et `--root`. La racine est absolue, canonique, sans lien
   symbolique, nommée d’après l’espace, possédée par l’UID effectif et en `0700`.
   Refuser l’UID 0.
2. Ouvrir `space.lock` avec `O_NOFOLLOW` et `O_CLOEXEC`, prendre un `flock` exclusif
   **non bloquant**, puis vérifier que le chemin désigne toujours l’inode verrouillé.
   Garder le descripteur jusqu’à la fin du processus. Rien n’est ouvert avant.
3. Lire la politique et la clé du coffre.
4. Ouvrir SQLite en lecture seule et comparer `server_space` à l’identité reçue. Une
   différence arrête le processus sans rien réécrire. Appliquer ensuite les migrations.
5. Rapprocher le coffre, les reçus et le moteur. Traiter les révocations connues.
6. Démarrer Connect, puis le planificateur.

### Politique posée par l’hôte

Le fichier est remplacé atomiquement par l’hôte. Le processus le relit avant chaque
admission. S’il est absent, invalide ou destiné à un autre espace, l’admission est
fermée.

```json
{
  "v": 1,
  "spaceId": "k3v7q2mzt5xw4hbn6rjc2ydfap",
  "revision": 4,
  "kind": "guest",
  "account": { "relayOrigin": "https://relay.example", "accountId": "acct_demo_0001" },
  "admission": "closed",
  "reason": "machineAuthorizationWithdrawn"
}
```

`account` vaut `null` pour un propriétaire non associé. Sinon, le compte annoncé
par le relais doit être identique. `admission: "closed"` bloque les nouveaux
départs et laisse finir les travaux en cours.

## Cycle de vie

L’hôte enregistre chaque transition dans `host.db` avant son effet. Au redémarrage,
il reprend l’étape inachevée. Chaque étape supporte la répétition.

| État | Unité et admission | Suites possibles |
| --- | --- | --- |
| `provisioning` | Arrêtée, fermée | `associating`, `retiring` |
| `associating` | Active, fermée | `active`, `retiring` |
| `active` | Active, ouverte | `suspended`, `retiring` |
| `suspended` | Active, fermée | `active`, `retiring` |
| `retiring` | En cours d’arrêt, fermée | `retired` |
| `retired` | Désactivée, données inaccessibles | `purged` |
| `purged` | Aucune ressource, trace minimale | Aucune |

- **Créer.** L’installation crée l’espace propriétaire. Une acceptation consomme
  l’invitation et réserve l’espace dans une même transaction. Ensuite viennent le
  compte Linux, la racine, la clé du coffre, la politique fermée et l’unité. Répéter
  l’acceptation renvoie le même `SpaceId`.
- **Associer.** L’espace génère sa clé et son `creation_id` dans `connect/` avant
  tout appel au relais. `space.bind` transmet le compte et l’instance confirmés.
  L’hôte vérifie leur unicité avant d’ouvrir l’admission.
- **Retirer.** Fermer l’admission et passer à `retiring`, prévenir le processus,
  puis arrêter tout le groupe de contrôle à l’échéance. Supprimer ensuite la
  politique et la clé du coffre, désactiver l’unité et réattribuer la racine à
  `root`. La purge supprime les données à l’échéance annoncée, puis le compte Linux.
  L’hôte cherche les échéances à son démarrage, puis toutes les heures.
- **Réinviter.** Une nouvelle invitation crée un nouvel espace, vide.
- **Restaurer.** Sur la même machine, un espace non retiré est rouvert avec
  `hold='restore'`. Sur une autre machine, les données entrent dans un **nouvel**
  espace, avec un nouveau `SpaceId` et une nouvelle instance. Dans les deux cas, les
  connexions passent à `reauth_required` et les mandats à `revoked`. La sauvegarde
  exclut `vault/`, `connect/`, `keys/`, `space.lock`, `staging/`, `logs/` et
  `config/.agsdl-machine-id`. Lever la retenue exige une réassociation et la preuve
  que l’ancien serveur ne démarrera plus le même travail.
- **Restaurer `host.db`.** Suspendre tous les espaces. Ne recréer aucune politique ni
  aucune clé manquante avant une nouvelle décision du propriétaire.

### Effacer les données d’un compte supprimé

Seule une suppression du compte **confirmée par Connect** engage l’effacement d’un
espace personnel. Le délai est `retentionDays`, dans la
[configuration de l’hôte](installation.md#configuration-de-lhôte).

| Situation | Données |
| --- | --- |
| Compte supprimé, confirmé par Connect | Inaccessibles aussitôt, effacées à l’échéance |
| Instance révoquée, y compris après un transfert vers un autre serveur | Conservées |
| Droits expirés, session refusée, compte suspendu, panne ou relais injoignable | Conservées |
| Relais qui n’annonce pas `macro-server-account-deletion-1` | Conservées |

1. L’espace applique d’abord le [retrait confirmé](connect.md#retrait-confirmé-par-connect) :
   il ferme les départs, arrête les travaux et envoie son accusé.
2. Si la réponse à cet accusé atteste aussi la suppression du compte, il demande à l’hôte :

   ```json
   {"v":1,"op":"space.retire","operationId":"…","reason":"accountDeleted","accountId":"…","instanceId":"…"}
   ```

3. L’hôte compare le compte et l’instance à `host.db`. Une différence donne
   `SPACE_IDENTITY_MISMATCH`. Il enregistre ensuite `retiring` et l’échéance, arrête
   l’unité, supprime la politique et la clé du coffre, puis réattribue la racine à `root`.
4. À l’échéance, il supprime la racine, le compte Linux et l’identité du compte dans
   `host.db`. Les autres espaces ne changent pas.

L’échéance part de la décision de l’hôte. Une répétition, un arrêt tardif ou une autre
valeur de `retentionDays` ne la déplacent pas. Une étape en échec est reprise au
démarrage de l’hôte ou au passage suivant. Si l’hôte ne répond pas, l’espace réessaie.
S’il est arrêté avant l’enregistrement, son prochain démarrage interroge de nouveau Connect.

**Recette du 26 décembre 2026.** Dans une [VM Ubuntu 24.04.5 ARM64 hors
ligne](../../dev/macro-server/system-test/account-lifecycle.md), le paquet
signé de test `156f1dac6` a conservé l’espace après déconnexion puis pendant
une panne du relais. Après confirmation de la suppression, la clé et la
politique ont disparu, l’unité a été désactivée et les données ont été
réservées à `root`. Avec une conservation d’un jour et l’horloge de la VM
avancée, un redémarrage du service hôte une minute avant l’échéance a
préservé les données et le délai. Après l’échéance, le répertoire, le compte
Linux et l’identité locale du propriétaire ont disparu. Le compte témoin
est resté actif.

**Limites.**

- L’hôte n’a pas de réseau et ne vérifie pas lui-même l’attestation. Il se fie à
  l’espace, qui ne peut renoncer qu’à ses propres données.
- Une suppression du compte postérieure à la révocation de l’instance n’est apprise
  qu’au prochain démarrage de l’espace. Un espace suspendu l’apprend après la levée de
  la suspension.
- L’échéance suit l’horloge de la machine.
- Les sauvegardes et les dossiers sortis de la racine ne sont pas effacés.
- `macro-server-setup` refuse ensuite cette machine, car il ne recrée pas l’espace du
  propriétaire. Il signale un compte Linux ou une clé manquants.
- Macro Connect fournit l’attestation uniquement après `confirm-account-deletion`.
  L’[appel automatique par le service de comptes](../../services/macro-connect/README.md#raccorder-la-suppression-dun-compte)
  a été vérifié sur la branche locale du service de comptes, sans déploiement. Un ancien retrait d’accès ne déclenche aucune purge.

### Remplacer une instance révoquée

Une restauration sur la même machine crée une nouvelle instance pour un espace
que l’hôte connaît déjà. [`Host::replace_instance`](../../src-tauri/crates/macro-server/src/host/lifecycle.rs)
fait ce remplacement avec les contrôles de `bind_space`. Sans preuve, `bind_space`
refuse toujours une autre instance que celle enregistrée.

L’hôte vérifie que la preuve porte sur la machine, l’espace, le compte,
l’instance enregistrée désormais révoquée et la nouvelle instance active. La preuve d’un ancien
remplacement ne permet donc pas de revenir en arrière. L’espace la transmet avec
[`space.replace`](#commandes-locales-vers-lhôte). L’hôte vérifie la
[signature du relais](../../services/macro-connect/README.md#preuve-de-remplacement)
avec la clé publique configurée par l’administrateur. Son défi aléatoire de 32 octets
est valable moins de 60 secondes, consommé dès la vérification et perdu au
redémarrage ou à l’émission du défi suivant. L’attestation décrit l’état lors
de la signature. Une révocation ultérieure reste possible, d’où la lecture
indépendante de l’état avant de lever la retenue.

1. Vérifier l’appelant, le compte, l’état `active` ou `suspended`, puis la preuve.
2. Dans une transaction, enregistrer la nouvelle instance et augmenter la révision.
   Fermer la politique avant de valider cette transaction.
3. Écrire la politique correspondant à l’état enregistré. Une suspension ou le
   retrait de l’autorisation de la machine reste en vigueur.

Après un arrêt, `resume` rétablit l’ancienne instance si la transaction n’a pas été
validée. Sinon, il termine avec la nouvelle. Répéter la demande donne le même
résultat sans nouvelle révision. Un départ admis avant le remplacement échoue à
`Admission::confirm`, car la révision a changé.

L’hôte ne lit pas l’espace et ignore donc la restauration. **Remplacer l’instance
avant d’appeler `release_hold`**. La retenue `restore` refuse les départs pendant
toute l’opération. `release_hold` exige ensuite ses propres preuves d’arrêt. Les
anciens mandats restent révoqués et les opérations incertaines ne sont pas relancées.
La [reprise après restauration](#reprendre-un-espace-restauré) suit cet ordre.

### Reprendre un espace restauré

[`reassociation::resume`](../../src-tauri/crates/macro-server/src/connect/host_client/reassociation.rs)
remet en service un espace propriétaire restauré, après confirmation de sa nouvelle
instance. La commande [`resume`](connect.md#restauration-sur-place) suit cette
séquence avec le client HTTPS et le verrou exclusif de l’espace.

1. Vérifier que les clés de l’espace sont celles de l’association confirmée.
2. Lire l’identité auprès de l’hôte. S’il connaît encore l’ancienne instance, lui
   transmettre la preuve de remplacement, puis relire son identité. Une réponse
   perdue est ainsi résolue sans second envoi.
3. Interroger le relais sur toutes les anciennes instances. La réponse doit porter
   sur la nouvelle instance, son compte et ses droits, citer exactement les
   instances demandées et contenir des dates cohérentes.
4. Lever la retenue et enregistrer l’association, l’appareil et le reçu **dans une
   seule transaction**. Un arrêt laisse l’espace retenu ou entièrement associé.
5. Libérer le verrou, puis demander `space.bind`. L’hôte démarre l’unité.

| Situation | Résultat |
| --- | --- |
| Ancienne instance active, ou révoquée depuis moins de 24 heures sur un serveur qui peut encore fonctionner | `FORMER_SERVER_ACTIVE`, retenue maintenue |
| Réponse incomplète, incohérente ou relative à une autre instance | Refus, retenue maintenue |
| Preuve refusée par l’hôte | `proof_refused`. La retenue reste en place. |
| Hôte déjà passé à la nouvelle instance, retenue maintenue | Répéter l’appel avec la même association |
| Association enregistrée, `space.bind` sans réponse | `Unbound`. Répéter l’appel, sans nouvelle preuve. |

**Ordre à suivre.** Révoquer l’ancienne instance et obtenir son accusé, ou attendre
24 heures, **avant** d’associer la nouvelle. L’association confirmée n’existe qu’en
mémoire jusqu’à l’étape 4. Ses droits expirent aussi 24 heures après la confirmation.
Si elle est perdue, révoquer cette instance et en créer une autre.

Après la reprise, le propriétaire réautorise chaque connexion et chaque mandat.
Un espace suspendu est refusé : lever d’abord la suspension.

### Fermer l’ancien serveur

Un mandat déjà validé survit jusqu’à 24 heures à la révocation de l’instance. Un
serveur coupé du relais continue donc ses départs.
[`recovery::withdraw`](../../src-tauri/crates/macro-server/src/recovery/hold.rs)
ferme son espace dans une seule transaction : retenue `association`, droits effacés,
mandats et connexions révoqués. Le service ne démarre ensuite que pour confirmer son
arrêt, puis se termine avec le code 78. L’instance reste enregistrée, ce qui interdit une nouvelle association et
permet à une restauration ultérieure de la citer. Seule une restauration remet cet
espace en service.

L’appelant lit d’abord la révocation auprès du relais. Il n’envoie l’accusé d’arrêt
**qu’après** le succès de `withdraw` et la fin des travaux. Le
[service résident](connect.md#retrait-confirmé-par-connect) suit cet ordre seul dès que Connect
confirme la révocation. `macro-server withdraw` sert lorsque le service est arrêté. La [recette entre deux machines](../../dev/macro-server/relay/attestations.md#transfert-entre-deux-machines-associées)
l’exécute avec le relais de test.

### Sauvegarde et reprise hors ligne (I4)

La bibliothèque Rust travaille sous le verrou exclusif de l’espace arrêté.
`back_up` copie les données et la configuration autorisée
dans un répertoire privé. La copie de la base intègre les transactions validées du
journal SQLite. Les empreintes détectent les dommages. La sauvegarde
reste en clair et sans signature, à conserver sur un support de confiance.

`restore` prépare les fichiers à part et échange les répertoires de données.
La commande `space` appelle `resume_and_open` sous le même verrou avant
d’ouvrir le coffre. Après une interruption, elle ne termine la restauration
que si la préparation correspond à l’opération enregistrée dans la base.
À défaut, l’espace reste bloqué et il faut restaurer de nouveau.
Les réceptions temporaires sont supprimées. Les révisions et horaires sont
conservés, mais la restauration ne lance aucun travail.

Tant que la retenue persiste, les restaurations successives cumulent les
instances à révoquer. Pour chaque instance susceptible de fonctionner ailleurs,
il faut un accusé d’application ou 24 heures écoulées depuis sa révocation.
Si la base remplacée est illisible, seules les instances connues de la sauvegarde
sont identifiables. Les effets externes postérieurs à la copie restent à vérifier.

Arrêter le service de l’espace et exécuter les commandes avec son identité
Linux, sous la politique de l’hôte. Utiliser des chemins absolus. Le dossier
de destination doit être absent et son parent accessible hors de la racine.
La clé du coffre n’est pas nécessaire.

```bash
macro-server backup --space-id "$space_id" --root "$root" --to "$backup"
```

Contrôler le nombre de fichiers omis. Ne restaurer qu’une copie de confiance.
**La restauration remplace les données de l’espace cible**, efface le coffre
et les clés Connect et bloque les départs. Conserver une copie distincte des
données actuelles avant de les remplacer. Une sauvegarde issue d’un autre
espace exige une cible vide.

```bash
macro-server restore --space-id "$space_id" --root "$root" --from "$backup"
```

Le code de sortie 0 confirme la fin de la commande hors ligne. Le code 73
signale un verrou déjà pris. Le bilan de restauration indique le nombre
d’instances antérieures, d’exécutions interrompues et d’opérations incertaines.
La réassociation et les preuves authentifiées de Connect restent nécessaires
avant toute reprise. Le lanceur appelle `reconcile` à son ouverture.

### Admission d’un départ

Le module Rust `policy` distingue trois contrôles. `PolicyGate::storage`
autorise l’ouverture du stockage pour l’association ou la révocation, même
si les départs sont suspendus. Un espace retiré reste inaccessible.
La commande `space` l’appelle après le verrou, avant de lire la clé et de
reprendre une restauration. En cas de refus, la commande quitte avec
le code `78`. Seul le fichier `space.lock` a pu être créé. Le propriétaire `root` de la politique est
fixé dans le code, sans option, variable ni profil de compilation pour le changer.
`PolicyGate::admit` relit la politique sous le verrou d’écriture SQLite et
compare l’espace, l’origine du relais et le compte avec la base. Après le
commit, `Admission::confirm` refuse le lancement si la politique a changé.
Dans ce cas, le moteur ne doit rien lancer et le serveur doit conserver
le résultat de ce refus.

Dans une même transaction `BEGIN IMMEDIATE`, vérifier la retenue, la validité des
droits, le mandat, la révision, les connexions et l’absence de travail actif.
Un invité n’a qu’un travail actif dans tout
son espace. Un déploiement n’en a jamais plus d’un.

Les droits expirent 24 heures après `rights_validated_at_ms`. L’heure utilisée est
`max(horloge, clock_floor_ms)`. Reculer l’horloge ou redémarrer ne prolonge donc
rien. Une nouvelle validation intervient après la lecture des révocations.

## Stockage

`host.db` appartient à l’hôte et contient uniquement l’administration. L’espace
utilise `data/macro.db`, avec les options WAL, clés étrangères et verrouillage de
[`open_pool`](../../src-tauri/src/db/mod.rs). Les tables du serveur partagent cette
base, car l’exécution et son reçu doivent être validés ensemble. Une seconde base
attachée en mode WAL ne garantirait pas cette atomicité après une panne.

Le lanceur de migrations refuse toute version inconnue. Les tables ci-dessous
forment donc une migration commune, vide et inactive dans Desktop. C’est la
[version 56](../../src-tauri/src/db/migrations/056_server_space.sql).
La [version 57](../../src-tauri/src/db/migrations/057_server_connect.sql)
ajoute les appareils, reçus, révocations et mandats de Connect. La
[version 58](../../src-tauri/src/db/migrations/058_server_schedules.sql)
relie chaque horaire à son déploiement et conserve les réservations et leurs
résultats, même après suppression de l’horaire. La
[version 59](../../src-tauri/src/db/migrations/059_server_macro_ai.sql)
enregistre le retrait de l’accès [Macro AI](macro-ai.md), les révisions du
plafond et la consommation de chaque appel invité. Elle ne crée aucun plafond.
Desktop laisse ces tables vides.

### `host.db`

```sql host
CREATE TABLE host_machine (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    machine_id TEXT NOT NULL CHECK (length(machine_id) = 36),
    public_key TEXT NOT NULL,
    guest_authorization TEXT NOT NULL DEFAULT 'absent'
        CHECK (guest_authorization IN ('absent', 'active', 'withdrawn'))
);
CREATE TABLE host_spaces (
    space_id TEXT PRIMARY KEY NOT NULL
        CHECK (length(space_id) = 26 AND space_id NOT GLOB '*[^a-z2-7]*'),
    kind TEXT NOT NULL CHECK (kind IN ('owner', 'guest')),
    state TEXT NOT NULL DEFAULT 'provisioning' CHECK (state IN
        ('provisioning', 'associating', 'active', 'suspended', 'retiring', 'retired', 'purged')),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    uid INTEGER NOT NULL UNIQUE CHECK (uid > 0),
    relay_origin TEXT,
    account_id TEXT,
    instance_id TEXT,
    created_at_ms INTEGER NOT NULL,
    purge_after_ms INTEGER,
    CHECK ((relay_origin IS NULL) = (account_id IS NULL)),
    CHECK (instance_id IS NULL OR account_id IS NOT NULL OR state = 'purged'),
    CHECK (kind = 'owner' OR account_id IS NOT NULL OR state = 'purged'),
    CHECK (state NOT IN ('active', 'suspended') OR instance_id IS NOT NULL),
    CHECK (state <> 'retired' OR purge_after_ms IS NOT NULL)
);
CREATE UNIQUE INDEX host_one_owner ON host_spaces(kind)
    WHERE kind = 'owner' AND state NOT IN ('retired', 'purged');
CREATE UNIQUE INDEX host_one_space_per_account ON host_spaces(relay_origin, account_id)
    WHERE state NOT IN ('retired', 'purged');
CREATE UNIQUE INDEX host_one_space_per_instance ON host_spaces(relay_origin, instance_id)
    WHERE instance_id IS NOT NULL;
CREATE TRIGGER host_space_identity BEFORE UPDATE ON host_spaces
WHEN NEW.space_id <> OLD.space_id OR NEW.kind <> OLD.kind OR NEW.uid <> OLD.uid
  OR (OLD.account_id IS NOT NULL AND NEW.state <> 'purged' AND
      (NEW.account_id IS NOT OLD.account_id OR NEW.relay_origin IS NOT OLD.relay_origin))
BEGIN SELECT RAISE(ABORT, 'immutable_space_identity'); END;
CREATE TRIGGER host_space_transition BEFORE UPDATE OF state ON host_spaces
WHEN NEW.state <> OLD.state AND (OLD.state || '>' || NEW.state) NOT IN (
    'provisioning>associating', 'provisioning>retiring',
    'associating>active', 'associating>retiring',
    'active>suspended', 'active>retiring',
    'suspended>active', 'suspended>retiring',
    'retiring>retired', 'retired>purged')
BEGIN SELECT RAISE(ABORT, 'invalid_space_transition'); END;
CREATE TRIGGER host_space_initial BEFORE INSERT ON host_spaces
WHEN NEW.state <> 'provisioning'
BEGIN SELECT RAISE(ABORT, 'invalid_space_transition'); END;
CREATE TRIGGER host_space_retained BEFORE DELETE ON host_spaces
BEGIN SELECT RAISE(ABORT, 'retained_space_identity'); END;
CREATE TABLE host_invitations (
    invitation_id TEXT PRIMARY KEY NOT NULL,
    relay_origin TEXT NOT NULL,
    account_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'cancelled')),
    expires_at_ms INTEGER NOT NULL,
    space_id TEXT UNIQUE REFERENCES host_spaces(space_id),
    CHECK ((state = 'accepted') = (space_id IS NOT NULL))
);
CREATE TRIGGER host_invitation_final BEFORE UPDATE ON host_invitations
WHEN OLD.state <> 'pending'
BEGIN SELECT RAISE(ABORT, 'invitation_already_resolved'); END;
```

À la purge, effacer le compte et l’instance de `host_spaces`. Garder le `SpaceId`,
l’UID et l’état. Les invitations résolues sont supprimées avec leur espace.

### Tables ajoutées à `macro.db`

```sql space
CREATE TABLE server_space (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    space_id TEXT NOT NULL CHECK (length(space_id) = 26 AND space_id NOT GLOB '*[^a-z2-7]*'),
    hold TEXT NOT NULL DEFAULT 'association' CHECK (hold IN ('none', 'association', 'restore')),
    relay_origin TEXT,
    account_id TEXT,
    instance_id TEXT,
    rights_generation INTEGER NOT NULL DEFAULT 0 CHECK (rights_generation >= 0),
    rights_validated_at_ms INTEGER,
    clock_floor_ms INTEGER NOT NULL DEFAULT 0,
    CHECK (hold <> 'none' OR (relay_origin IS NOT NULL AND account_id IS NOT NULL
        AND instance_id IS NOT NULL AND rights_validated_at_ms IS NOT NULL))
);
CREATE TABLE server_operations (
    operation_id TEXT PRIMARY KEY NOT NULL,
    actor_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    params_sha256 TEXT NOT NULL CHECK (length(params_sha256) = 64),
    state TEXT NOT NULL DEFAULT 'accepted'
        CHECK (state IN ('accepted', 'succeeded', 'failed', 'unknown')),
    receipt_json TEXT CHECK (receipt_json IS NULL OR json_type(receipt_json) = 'object'),
    created_at_ms INTEGER NOT NULL,
    CHECK ((state = 'accepted') = (receipt_json IS NULL))
);
CREATE TRIGGER server_operation_identity BEFORE UPDATE ON server_operations
WHEN NEW.operation_id <> OLD.operation_id OR NEW.actor_id <> OLD.actor_id
  OR NEW.kind <> OLD.kind OR NEW.target_id <> OLD.target_id
  OR NEW.params_sha256 <> OLD.params_sha256 OR OLD.state IN ('succeeded', 'failed')
BEGIN SELECT RAISE(ABORT, 'immutable_operation'); END;
CREATE TABLE server_connections (
    connection_id TEXT PRIMARY KEY NOT NULL,
    class TEXT NOT NULL CHECK (class IN ('model', 'mcp')),
    binding_sha256 TEXT NOT NULL CHECK (length(binding_sha256) = 64),
    state TEXT NOT NULL DEFAULT 'reauth_required'
        CHECK (state IN ('active', 'reauth_required', 'revoked')),
    generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
    pending_generation INTEGER,
    pending_operation_id TEXT REFERENCES server_operations(operation_id),
    CHECK (state <> 'active' OR generation > 0),
    CHECK (pending_generation IS NULL OR pending_generation = generation + 1),
    CHECK ((pending_generation IS NULL) = (pending_operation_id IS NULL))
);
CREATE TRIGGER server_connection_identity BEFORE UPDATE ON server_connections
WHEN NEW.connection_id <> OLD.connection_id OR NEW.class <> OLD.class
  OR NEW.binding_sha256 <> OLD.binding_sha256 OR NEW.generation < OLD.generation
BEGIN SELECT RAISE(ABORT, 'immutable_connection'); END;
CREATE TABLE server_deployments (
    deployment_id TEXT PRIMARY KEY NOT NULL,
    system_key TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'enabled' CHECK (state IN ('enabled', 'suspended', 'removed')),
    mandate TEXT NOT NULL DEFAULT 'none' CHECK (mandate IN ('none', 'active', 'revoked')),
    active_revision INTEGER NOT NULL CHECK (active_revision > 0),
    CHECK (state <> 'removed' OR mandate <> 'active'),
    FOREIGN KEY (deployment_id, active_revision)
        REFERENCES server_deployment_revisions(deployment_id, revision) DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX server_one_deployment_per_system ON server_deployments(system_key)
    WHERE state <> 'removed';
CREATE TABLE server_deployment_revisions (
    deployment_id TEXT NOT NULL REFERENCES server_deployments(deployment_id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    blueprint_id TEXT NOT NULL,
    number INTEGER NOT NULL,
    plan_sha256 TEXT NOT NULL CHECK (length(plan_sha256) = 64),
    configuration_json TEXT NOT NULL CHECK (json_type(configuration_json) = 'object'),
    PRIMARY KEY (deployment_id, revision),
    FOREIGN KEY (blueprint_id, number) REFERENCES architect_versions(blueprint_id, number) ON DELETE RESTRICT
);
CREATE TRIGGER server_revision_immutable BEFORE UPDATE ON server_deployment_revisions
BEGIN SELECT RAISE(ABORT, 'immutable_revision'); END;
CREATE TABLE server_revision_connections (
    deployment_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    slot TEXT NOT NULL,
    connection_id TEXT NOT NULL REFERENCES server_connections(connection_id),
    PRIMARY KEY (deployment_id, revision, slot),
    FOREIGN KEY (deployment_id, revision)
        REFERENCES server_deployment_revisions(deployment_id, revision) ON DELETE CASCADE
);
CREATE TABLE server_runs (
    system_id TEXT PRIMARY KEY NOT NULL REFERENCES architect_launch_runs(system_id),
    deployment_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    operation_id TEXT UNIQUE REFERENCES server_operations(operation_id),
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    FOREIGN KEY (deployment_id, revision)
        REFERENCES server_deployment_revisions(deployment_id, revision)
);
CREATE UNIQUE INDEX server_one_active_run ON server_runs(deployment_id) WHERE ended_at_ms IS NULL;
```

- `system_key` désigne l’origine approuvée, jamais un simple nom importé.
- Une même opération renvoie son reçu si l’acteur, le type, la cible et l’empreinte
  sont identiques. Sinon, elle est refusée. L’empreinte exclut les secrets.
- L’échéance d’un départ reste dans
  [`architect_launch_schedule_runs`](../../src-tauri/src/db/migrations/053_architect_launch_schedules.sql),
  dont l’unicité convient déjà. C5 ajoute le fuseau IANA et les motifs de refus.
- Les limites des invités et leurs compteurs relèvent d’I3. L’existence d’un seul
  travail actif par espace invité se contrôle dans la transaction d’admission.
- Si `server_space` est vide, les chemins du serveur restent inactifs. Desktop ne
  crée jamais cette ligne.

## Déclarations MCP personnelles

Dans un espace personnel, `McpServer::save` enregistre dans `app_settings`
la déclaration approuvée par l’hôte pour une connexion. Elle contient notamment
l’adresse HTTPS, le nom du secret, son mode de transmission, le protocole et les
[outils de lecture](mcp.md#déclarer-un-service) qu’une version peut utiliser.
La valeur du secret reste dans le coffre. À la réouverture, `McpServer::load`
vérifie que la connexion est active et correspond toujours à la déclaration.
Une clé renouvelée reste utilisable. Une révocation bloque la lecture avant
tout échange réseau.

Un appareil associé gère ces connexions avec les opérations scellées
[`connections.*`](../../contracts/macro-pilot/v2/macro-server/contract.md#connexions-mcp).
Le secret est écrit d’abord. La déclaration et le reçu le sont ensuite dans une
même transaction, qui relit la politique, l’association et le droit
`connections.manage`. Le producteur n’annonce cette fonction que si l’hôte l’active.

La restauration ne lance aucun appel. L’hôte doit encore vérifier les permissions
et le plan avant de demander le catalogue avec `list_tools`. L’essai HTTPS local
couvre la lecture paginée après réouverture du stockage. L’exécution d’un outil
est décrite dans la page sur les [services MCP personnels](mcp.md).

## Coffre

L’API native `keyring` de l’[association Desktop](../../src-tauri/src/commands/pilot_secrets/native.rs)
dépend sous Linux d’une session graphique. Le serveur utilise donc trois fichiers
chiffrés, séparés par classe : `vault/model.json`, `vault/mcp.json` et
`connect/identity.json`.

L’hôte crée une clé de 256 bits par espace et la chiffre avec
`systemd-creds encrypt --name=space-kek`. systemd la fournit au seul processus dans
`$CREDENTIALS_DIRECTORY`. Une copie de la racine sans cette clé ne révèle donc aucun
secret. L’administrateur `root` de la machine peut toujours les lire.

```json
{
  "format": "macro-space-vault/1",
  "spaceId": "k3v7q2mzt5xw4hbn6rjc2ydfap",
  "class": "mcp",
  "entries": {
    "conn_demo_catalogue@3": { "nonce": "<96 bits, base64url>", "ciphertext": "<base64url>" }
  }
}
```

Chaque valeur est chiffrée en AES-256-GCM avec un nonce aléatoire. Les données
associées sont le tableau JSON compact
`["macro-space-vault/1", spaceId, class, connectionId, generation]`. Déplacer une
entrée vers un autre espace, une autre classe ou une autre génération rend sa
lecture impossible. Dans `connect`, l’identifiant est `instance-key`,
`creation-id` ou `service-session`.

**Lecture.** Exiger une connexion `active`, une liaison identique et la génération
exacte. La liaison réutilise les éléments de
[`secret_id`](../../src-tauri/src/architect_launch.rs) : origine, serveur, nom et
destination. Une nouvelle destination demande une nouvelle connexion. La valeur
n’est transmise qu’à l’adaptateur autorisé. Elle n’a ni `Debug` ni sérialisation.

**Écriture**, avec la génération attendue `n` :

1. SQLite réserve `pending_generation = n + 1` si la génération vaut toujours `n`.
2. Le coffre ajoute l’entrée `n + 1` par remplacement atomique et synchronisé.
3. SQLite active `n + 1`, efface la réservation et enregistre le reçu.
4. Le coffre supprime l’entrée `n`.

**Révocation.** SQLite passe à `revoked` avec
`coalesce(pending_generation, generation) + 1` et efface la réservation. Le coffre
supprime ensuite les entrées. Un renouvellement en retard ne peut plus activer sa
valeur. Un renouvellement automatique exige l’état `active`. Une reconnexion
demandée par l’utilisateur peut partir de `revoked`, avec la génération courante.

**Reprise au démarrage.** Si l’entrée réservée existe et se déchiffre, terminer
l’étape 3. Cela préserve un jeton de renouvellement à usage unique. Sinon, effacer la
réservation et conclure l’opération en échec. Supprimer les entrées qui ne
correspondent à aucune génération active. Si une entrée active manque, passer à
`reauth_required`.

Un fichier illisible ou une clé incorrecte rend le coffre indisponible, **sans
quarantaine ni remplacement**. Le magasin Desktop actuel recrée un coffre vide après
une corruption. Le serveur ne reprend pas ce comportement. Aucune valeur n’apparaît
dans les erreurs, journaux, arguments, variables d’environnement ou sauvegardes.

## Interfaces par mission

Interfaces proposées côté serveur. Le moteur reçoit le type partagé `Space` de F1.

```rust
pub struct ServerSpaceId(/* privé */);      // parse() et generate(), sans valeur par défaut
pub struct MachineId(/* privé */);    // aucun From entre les deux types

pub struct SpacePaths { pub data: PathBuf, pub config: PathBuf, pub logs: PathBuf }
pub struct SpaceContext { pub space_id: ServerSpaceId, pub paths: SpacePaths }

pub trait AdmissionPolicy { fn check(&self) -> Result<(), SpaceError>; }
pub trait SecretSource {
    fn read(&self, connection: &ConnectionRef) -> Result<SecretValue, SpaceError>;
}
```

| Mission | Consomme | Fournit |
| --- | --- | --- |
| F1 | `Space` et `EngineHost` | Types sans Tauri. Desktop fournit ses chemins historiques et un `SpaceId` local non publié. Le moteur ne lit ni `MACRO_CONFIG_DIR` ni `HOME`. |
| C2 | Processus, unité, arborescence, codes de sortie | Installation, service de l’hôte, comptes Linux et `host.db`. Le binaire minimal de 0D accepte `--space-id` et `--root`. |
| C3 | Verrou, tables de l’espace, coffre et reprise | `SpaceStore::open(espace verrouillé, clé)` qui garde le verrou, la base et le coffre ensemble. |

La cryptographie peut s’appuyer sur `ring`, déjà présent dans `Cargo.lock` comme
dépendance indirecte, pour AES-256-GCM et Ed25519. L’ajout direct revient à F1.

| Code | Sens |
| --- | --- |
| `SPACE_LOCKED` | Un autre processus possède la racine. |
| `SPACE_IDENTITY_MISMATCH` | La racine, la base, la politique ou le compte ne correspond pas. |
| `SPACE_ROOT_INVALID` | Chemin, propriétaire, mode ou type incorrect. |
| `SPACE_STORAGE_INVALID` | Base endommagée, partagée, perdue ou d’une version inconnue. |
| `SPACE_STORAGE_FAILED` | Échec de lecture ou d’écriture de SQLite. |
| `SPACE_ADMISSION_CLOSED` | Politique, retenue ou droits expirés. |
| `VAULT_UNAVAILABLE` | Clé absente, fichier illisible ou authentification échouée. |
| `CONNECTION_REAUTH_REQUIRED` | Connexion absente, révoquée ou à renouveler. |
| `GENERATION_CONFLICT` | La connexion a changé depuis la lecture du client. |
| `OPERATION_CONFLICT` | Identifiant d’opération déjà utilisé pour une autre demande. |
| `INVALID_REQUEST` | Demande mal formée ou trop grande. |
| `RESOURCE_NOT_FOUND` | Ressource absente **ou** appartenant à un autre espace, sans distinction. |

## Réalisation C3

Le code est dans [`macro-server`](../../src-tauri/crates/macro-server/src/store.rs).
Les règles suivantes précisent le contrat.

- Le serveur crée sa base à partir de
  [sa propre liste](../../src-tauri/crates/macro-server/src/migrations.rs) des
  fichiers SQL de Desktop. Un test Desktop compare les deux schémas. Une base sans
  ligne `server_space`, comme un profil Desktop, est refusée.
- SQLite utilise `synchronous=FULL`, contrairement à Desktop. Sinon, une coupure de
  courant pourrait annuler une révocation ou un reçu déjà confirmés.
- La base est contrôlée avant le coffre. Une base étrangère est refusée sans modifier
  aucun fichier de la racine. `space.lock` est le seul fichier créé avant ce contrôle.
  Si l’index `macro.db-shm` manque, SQLite le crée pour lire le journal, puis il est
  retiré.
- Un arrêt brutal peut laisser un journal WAL réduit à son en-tête. Le serveur
  lit alors la base seule, sauf si l’index indique que des changements confirmés
  manquent. Sans index, il ne peut pas distinguer ce cas d’un journal tronqué.
- Lors de la création, le serveur accepte un journal d’annulation indiquant une
  base initialement vide uniquement si le fichier est vide ou si sa première
  page ne contient aucun objet. Pour une base existante, il contrôle les
  enregistrements du journal puis laisse SQLite effectuer l’annulation sur une
  copie privée. Il vérifie son intégrité et son appartenance à l’espace avant de
  reprendre l’original. Si le dossier temporaire du service manque de place,
  la commande quitte avec le code 74 et conserve les fichiers d’origine.
- L’ouverture consomme le `LockedSpace` unique. Les appelants partagent le même
  `SpaceStore` afin de sérialiser les modifications du coffre. Une garde prolonge
  le verrou sans permettre une deuxième ouverture.
- Chaque connexion SQLite garde le verrou jusqu’à sa fermeture réelle, même si elle
  survit à `SpaceStore`. Le binaire le garde jusqu’à la fin du processus.
- Une valeur visible dans le coffre n’est confirmée qu’après la synchronisation du
  fichier et de son dossier. Au démarrage ou après un échec, le fichier est réécrit
  avant la confirmation. Si l’écriture échoue encore, l’opération reste en attente.
- Une base absente n’est pas recréée si le coffre contient des entrées.
- Toutes les entrées sont déchiffrées au démarrage. Un seul échec rend le coffre
  indisponible. SQLite peut avoir terminé une annulation avant ce contrôle.
- `vault/` et `connect/` sont créés s’ils manquent, car une restauration les exclut.
  `data/` et `config/` doivent déjà exister.
- Les secrets Connect n’ont pas de ligne SQLite. Leur fichier est remplacé en une
  seule étape.
- Une valeur est limitée à 64 Kio et un fichier du coffre à 16 Mio.

## Scénarios vérifiables

`Schéma` signifie que la règle SQL a été essayée ici. Les autres scénarios
restent à exécuter par la mission indiquée.

| N° | Situation | Résultat attendu | Preuve |
| --- | --- | --- | --- |
| S1 | Accepter deux fois une invitation | Un espace, même `SpaceId` | Schéma, C2 |
| S2 | Associer un compte ou une instance déjà utilisés | Refus, premier espace inchangé | Schéma, C2 |
| S3 | Démarrer deux processus sur une racine, puis tuer le premier | Le second sort en `73`. Un nouveau démarrage réussit après la mort du premier. | Prototype, C3 |
| S4 | Lancer A avec la racine de B, un lien symbolique ou une base copiée de B | Refus avant toute écriture | C3 |
| S5 | Lire B depuis le compte Linux de A, puis depuis un outil de A | Refus sans révéler l’existence de la ressource | 0D, Q4 |
| S6 | Lire la base ou le coffre de A depuis un outil de A | Refus par le bac à sable | Q4 |
| S7 | Couper entre chaque étape d’une écriture de secret | Ancienne ou nouvelle valeur complète, jamais une valeur orpheline utilisée | Prototype, C3 |
| S8 | Révoquer pendant un renouvellement | État `revoked`, ancienne et nouvelle valeurs inutilisables | Prototype, C3 |
| S9 | Déplacer une entrée du coffre entre espaces, classes ou générations | Déchiffrement refusé | Prototype, C3 |
| S10 | Répéter une opération, puis changer ses paramètres | Même reçu, puis refus | Schéma, C4 |
| S11 | Tester à 24 heures moins 1 ms, à 24 heures, puis reculer l’horloge | Autorisé, refusé, toujours refusé | Prototype, C5 |
| S12 | Admettre deux travaux du même déploiement | Un seul actif | Schéma, C5 |
| S13 | Interrompre l’enregistrement d’une exécution | Ni exécution ni reçu | Schéma, I1 |
| S14 | Retirer A pendant un travail, redémarrer, restaurer A | A reste arrêté. B continue. | Schéma pour l’état terminal, I2 |
| S15 | Réinviter le compte de A | Nouvel espace vide et nouvel UID | Schéma, I2 |
| S16 | Restaurer sur une seconde machine | Nouvelle identité, connexions et mandats à autoriser | I4 |
| S17 | Redémarrer sans session graphique | Coffre, base et planificateur rouverts | C2, C3, Q4 |
| S18 | Restaurer sur la même machine, puis remplacer l’instance révoquée, avec un arrêt à chaque étape | Ancienne ou nouvelle instance complète, aucun ancien départ relancé | I2, relais simulé |

## Preuves et limites

**Essayé le 23 décembre 2026** sur Ubuntu 24.04 ARM64, avec SQLite 3.45.1,
systemd 255 et Bubblewrap 0.9.0. Un script temporaire a extrait les blocs SQL de
ce document et créé des bases avec des données fictives. Il a été supprimé ensuite.

- 48 contrôles réussis : contraintes, transitions, atomicité, reprise du coffre
  après un arrêt forcé à chaque étape intermédiaire, chiffrement lié à l’identité
  et verrou.
- Les tables de l’espace s’ajoutent aux migrations réelles 046, 049, 050, 051 et
  053. Seule la table parente `engine_start030_requests` était simulée.
- `systemd-analyze verify` accepte l’unité, avec un exécutable de remplacement.
- Dans une unité utilisateur, Bubblewrap démarre avec `NoNewPrivileges`, les
  familles d’adresses indiquées et la délégation. Il échoue avec
  `RestrictNamespaces=yes`, sans `AF_NETLINK` ou avec le seul filtre
  `@system-service`. Cet essai ne couvrait pas l’isolation des fichiers
  utilisée par l’unité système.

**Reste à vérifier**

- Dans la [VM de recette](installation.md#recette-du-service-de-lhôte), `UbuntuSystem`
  démarre et active l’unité du propriétaire. Il n’y a créé aucun invité. Ses tests simulent
  les outils et l’arrêt avant ou après chaque commande.
- Aucun droit `root` n’était disponible. Les comptes Linux, `LoadCredentialEncrypted`,
  `ProtectSystem`, `IPAddressDeny` et l’isolation entre deux UID ne sont pas prouvés.
  C2 et Q4 les testent dans l’unité système finale, sur ARM64 et x86-64.
- La machine d’essai restreint les espaces de noms avec AppArmor et possède un profil
  Bubblewrap ajouté localement. Aucun paquet Ubuntu ne le fournit à cet emplacement. C2
  doit installer une politique qualifiée, sans désactiver la restriction globale.
- Les [tests de redémarrage](../../src-tauri/crates/macro-server/tests/restart.rs)
  utilisent le binaire Rust sur deux espaces temporaires et des clés distinctes.
  Ils couvrent les interruptions par `SIGKILL`, la continuité des écritures dans
  le second espace et la reprise après interruption de la création ou du premier
  journal WAL. Les deux
  espaces partagent un UID et les propriétaires des politiques sont simulés.
  Ces essais ne couvrent ni une coupure électrique ni un redémarrage de la
  machine par systemd.
- C4 définit la session de service et le défi de signature de machine.
  I2 définit la preuve d’acceptation des invitations et, avec le relais, celle du
  remplacement d’une instance. `host.db` ne garde que l’instance courante. Le
  relais doit garantir qu’un identifiant révoqué n’est jamais réattribué. C2 choisit la plage d’UID. L’administrateur
  choisit la durée avant purge avec `retentionDays`.
