# Installer Macro Server sur Linux

**Livrable C2 pour le lot 1A.** Ce document couvre le paquet Ubuntu 24.04 LTS, sa
signature et la préparation de l’espace du propriétaire. Il applique le
[contrat des espaces](spaces.md).

> **Le service ne peut pas encore être utilisé.** Le binaire vérifie l’espace, puis
> quitte avec le code 69. L’installation prépare donc l’espace, constate cet arrêt
> et se termine aussi avec le code 69. Elle n’active pas l’unité et n’affiche aucun
> lien d’association. Aucun paquet ni aucune clé de signature ne sont publiés.

## Installer

Sur Ubuntu 24.04, définir `version` et `arch` (`arm64` ou `amd64`) selon le nom du paquet.

```sh
sudo sh install.sh --package "macro-server_${version}_${arch}.deb" \
  --signature "macro-server_${version}_${arch}.deb.sig" --keyring macro-server.gpg
```

[`install.sh`](../../dev/macro-server/install.sh) effectue les opérations suivantes.

1. Copier les trois fichiers dans un dossier privé. La suite n’utilise que ces copies.
2. Vérifier la signature avec `gpgv`, fourni avec Ubuntu. Il faut une signature
   unique, d’une clé du trousseau indiqué, ni expirée ni révoquée. L’empreinte de la
   clé est affichée.
3. Vérifier le nom et l’architecture du paquet. Refuser si un espace fonctionne.
   La mise à jour d’un service actif relève du lot 4.
4. Installer avec `apt-get`, qui ajoute les dépendances et refuse une version antérieure.
5. Préparer l’espace, démarrer l’unité, puis l’activer au démarrage de la machine
   **seulement si elle s’est déclarée prête**. En cas d’échec du démarrage,
   arrêter et désactiver l’unité, même si elle était activée auparavant.

Un refus aux étapes 1 à 3 ne modifie pas la machine. **Le trousseau désigne la clé
de confiance.** Il doit venir d’une autre source que le paquet. La publication devra
fournir la clé officielle avec la commande d’installation.

| Code | Sens |
| --- | --- |
| `0` | L’unité fonctionne et démarrera avec la machine. |
| `1` | Refus ou échec, expliqué sur la sortie d’erreur. |
| `64` | Options incorrectes. |
| `69` | L’espace est prêt, mais cette version du serveur ne peut pas le servir. |

`apt-get` peut aussi renvoyer son propre code, par exemple `100`.

## Contenu du paquet

| Fichier | Rôle |
| --- | --- |
| `/usr/lib/macro-server/macro-server` | Serveur |
| `/usr/sbin/macro-server-setup` | Préparation (`prepare`) et démarrage (`start`) de l’espace du propriétaire |
| `/usr/lib/systemd/system/macro-server@.service` | [Unité](../../dev/macro-server/package/macro-server@.service), une instance par espace |
| `/etc/apparmor.d/macro-server` | Autorise ce seul programme à créer les espaces de noms requis par Bubblewrap. La restriction globale d’Ubuntu reste active. |

L’unité reprend les propriétés du contrat et ajoute :

- `HOME`, fixé à `home/` dans la racine de l’espace, car Argentic en a besoin ;
- `MemoryMax=75%`, `TasksMax=4096` et `CPUQuota=400%`. Ces valeurs sont provisoires
  et se modifient avec `systemctl edit` ;
- les codes 64 et 69 parmi ceux qui ne provoquent pas de redémarrage. Retirer 69 si
  ce code devient un état passager.

Le paquet prend la version de Macro, inscrite dans `package.json`. Desktop et Server
partagent leur moteur dans le même dépôt.

## Préparation de l’espace

`macro-server-setup prepare` crée ce que prévoit le
[contrat](spaces.md#racine-privée), avec en plus le dossier `home/`. Il enregistre
d’abord l’identifiant dans `host/owner-space`. Une préparation interrompue reprend
avec le même identifiant.

- **Compte.** `ms-<SpaceId>`, sans mot de passe ni shell. L’UID est le premier libre
  après le plus grand déjà utilisé entre 70000 et 79999. Cette plage évite celles de
  systemd et des UID subordonnés.
- **Racine.** Elle est construite sous un nom temporaire, puis renommée. `root`
  n’écrit plus dedans ensuite.
- **Clé du coffre.** 32 octets aléatoires, chiffrés par
  `systemd-creds encrypt --name=space-kek`. La valeur en clair ne passe que par des
  tubes. Une clé existante n’est jamais remplacée.
- **Politique.** Admission fermée et compte `null`, avec le motif
  `associationRequired`, que le service de l’hôte devra reconnaître. Le serveur
  la contrôle à chaque démarrage, avant la clé et la base. Il exige les
  propriétaires et modes du contrat, et sort en `78` si elle manque ou diffère.

Une fois l’espace prêt, une nouvelle exécution le contrôle sans rien recréer. Une
clé, une politique ou une racine manquante est signalée comme une perte. Le groupe
Linux doit conserver son GID. Les dossiers `data/`, `config/` et `home/` doivent
toujours appartenir au compte de service et conserver le mode `0700`.

**Désinstaller** arrête et désactive les espaces. Leurs données, clés et comptes
restent, même avec `apt purge`.

### Reprise par le service de l’hôte

Le [module hôte](../../src-tauri/crates/macro-server/src/host/mod.rs) importe
l’identifiant et l’UID dans `host.db`. Après validation de la transaction, il
renomme `host/owner-space` en `host/owner-imported`. Ce justificatif sert à
reconnaître une réinstallation. Il ne permet pas de reconstruire une base perdue.

Après cet import, `prepare` contrôle les fichiers existants. `start` rend 69
pour éviter un démarrage indépendant de la politique de l’hôte. La commande
`macro-server host` reste à raccorder aux
[opérations sur Ubuntu](spaces.md#opérations-sur-ubuntu). Les essais du module hôte
utilisent des comptes et des unités simulés.

## Construire et signer

Construire sur Ubuntu 24.04 pour l’architecture de la machine.

```sh
bun dev/macro-server/build-package.mjs --output dist/macro-server
```

`--binary <programme>` empaquette un binaire déjà compilé, y compris pour l’autre
architecture. Le script déduit l’architecture et les dépendances du programme. Il
refuse la simulation `reference`, une bibliothèque imprévue ou une glibc plus récente
que celle d’Ubuntu 24.04. À binaire et date identiques, le paquet est identique.

Le script ne signe rien. Le responsable de la publication signe chaque paquet et
exporte la clé publique, sans armure ASCII :

```sh
gpg --local-user <empreinte> --detach-sign "macro-server_${version}_${arch}.deb"
gpg --export <empreinte> > macro-server.gpg
```

## Tests

```sh
MACRO_SERVER_REQUIRE_SANDBOX=1 bun test ./dev/macro-server/package.test.ts
```

Exécuter `bun install` d’abord. Les tests demandent Ubuntu 24.04 et Bubblewrap. Sans eux, ils sont ignorés, sauf avec
la variable ci-dessus. Ils ne demandent ni `root` ni réseau.
`MACRO_SERVER_TEST_BINARY=<programme>` ajoute l’ouverture de l’espace préparé par un
vrai serveur. Le compilateur `cc` sert à construire une
[bibliothèque de test](../../src-tauri/crates/macro-server/tests/support/owners.c)
qui présente au processus les propriétaires enregistrés par le faux `chown`. Le programme et le paquet ne la contiennent pas.

Chaque test installe un paquet factice, signé par une clé jetable, dans une
[racine temporaire](../../dev/macro-server/sandbox.ts). `apt-get`, `dpkg`, `gpgv` et
`useradd` y sont réels. `systemctl`, le chargement AppArmor et les changements de
propriétaire sont simulés. `systemd-creds` est réel, mais utilise sa clé nulle.

**Vérifications du 23 décembre 2026 sur Ubuntu 24.04 ARM64 avec systemd 255**

- Refus d’un paquet modifié, d’une autre clé, d’une clé expirée ou révoquée, d’une
  signature double, d’une autre architecture et d’une version antérieure.
- Installation, reprise, répétition, pertes, désinstallation et purge.
- Unité acceptée par `systemd-analyze verify` et profil compilé par `apparmor_parser`.
- Paquet ARM64 construit avec le vrai binaire. Deux ouvertures successives
  de la même base et du même coffre aboutissent au code 69 attendu.

### Recette système (Q4)

[`run.sh`](../../dev/macro-server/system-test/run.sh) installe le vrai paquet dans une
machine virtuelle jetable Ubuntu 24.04 de la même architecture que l’hôte.
Il demande KVM, QEMU, `xorriso` et, sur ARM64, `qemu-efi-aarch64`. Il signe le paquet avec une clé
créée pour l’essai. SSH n’écoute que sur la boucle locale. La machine virtuelle a
2 processeurs et 3 Gio de mémoire, et télécharge ses dépendances chez Ubuntu.

```sh
arch=$(dpkg --print-architecture)
image=noble-server-cloudimg-$arch.img
url=https://cloud-images.ubuntu.com/noble/current
curl -fO "$url/$image" -fO "$url/SHA256SUMS" -fO "$url/SHA256SUMS.gpg"
gpgv --keyring /usr/share/keyrings/ubuntu-cloudimage-keyring.gpg SHA256SUMS.gpg SHA256SUMS &&
  grep "$image\$" SHA256SUMS | sha256sum -c &&
  bash dev/macro-server/system-test/run.sh dist/macro-server/macro-server_*_"$arch".deb "$image"
```

`TMPDIR=/dev/shm` évite un disque chargé (environ 1 Gio). `KEEP=1` conserve le disque
et la console de la machine virtuelle.

**Résultat du 23 décembre 2026 : 115 contrôles réussis, aucun échec, en 133 secondes.**
Paquet `0.1.8` compilé en mode release depuis `ff788c05`, sur DGX ARM64. Machine
virtuelle : Ubuntu 24.04.5, noyau 6.8.0-155, systemd 255.4.

| Sujet | Avec le vrai serveur | Avec le témoin |
| --- | --- | --- |
| Installation | Paquet modifié et autre clé refusés sans rien installer. Code 69, unité désactivée, même identifiant et même clé à la répétition. | `start` rend 0 et active l’unité. Une installation est refusée tant qu’un espace fonctionne. |
| systemd | La clé fournie par `LoadCredentialEncrypted` ouvre la base et le coffre. Codes 69 et 73 sans redémarrage automatique. | Limites de mémoire, tâches et CPU appliquées, cgroup délégué au compte. Relance après `SIGKILL`. Code 74 relancé, puis abandonné après 5 démarrages en 300 secondes. |
| Propriétaires | UID 70000 et 70001. Aucun ne lit la racine, la base ou la politique de l’autre, ni `host/`, ni une clé, même la sienne. Ouvrir l’espace de l’autre rend 78. | Même refus depuis l’unité. `/etc` et `/var/lib/macro-server` en lecture seule, aucune capacité. |
| Verrou | Code 73 si un autre processus du compte le tient, sans effet sur l’autre espace. Libéré par `SIGKILL`. | Code 73 pour un vrai serveur lancé en parallèle. |
| AppArmor | Profil chargé, restriction globale active. | Bubblewrap démarre dans l’unité. Sans le profil, il échoue avec `Failed RTM_NEWADDR: Operation not permitted`. |
| Redémarrage | Base et coffre rouverts. Après une coupure brutale, l’unité activée démarre seule et rend 69. | L’unité activée revient seule, l’autre reste arrêtée. |
| Désinstallation | `remove` et `purge` gardent données, clés et comptes. Une réinstallation les reprend. | |

**Ce que la recette ne prouve pas**

- **Le vrai serveur ne reste pas actif.** Un [témoin](../../dev/macro-server/system-test/witness.py),
  monté à sa place, tient le verrou et envoie `READY=1`. Il valide l’unité et
  l’installateur, pas l’arrêt propre du serveur ni le confinement de ses outils.
- Le second espace vient de `macro-server-setup`, dont l’essai lève le refus
  d’en créer un deuxième. Le service de l’hôte n’est pas testé.
- La coupure tue la machine virtuelle au repos. La perte de blocs sur le disque et une
  coupure pendant une écriture ne sont pas couvertes.
- La machine virtuelle n’a pas de TPM. `systemd-creds` y signale que sa clé
  (`/var/lib/systemd/credential.secret`) est sur un support non chiffré. Une copie
  complète du disque permet donc de déchiffrer la clé du coffre.
- Une unité activée qui rend 69 laisse la machine à l’état `degraded` au démarrage.

Le même jour, les 28 tests sous Bubblewrap ont réussi avec ce binaire, sur tmpfs et avec
`--timeout=30000`. Un premier passage sur le disque très chargé avait dépassé le délai
par défaut de 5 secondes dans 14 tests.

### Recette x86-64

Une autre VM KVM Ubuntu 24.04.5, noyau 6.8.0-155 et systemd 255, a reçu le
paquet amd64 0.1.8 issu de `ff788c05` (profil release sans optimisation).
Le contrôle indépendant de l’archive et des journaux confirme le binaire
ELF x86-64 et l’empreinte SHA-256 du paquet
`b8a60b7036ea38a91e954f55b33d8da68f91a3bed1f75173780a45c981bb43e6`.

L’installation a vérifié une signature de test. La clé jetable et la signature
ne sont plus disponibles pour une seconde vérification. La sonde sous le
compte dédié confirme les limites de 4 CPU, 1 392 850 304 octets et 4 096 tâches.
Après redémarrage de la VM, l’unité reste désactivée et inactive. La réouverture
manuelle retrouve la clé et la politique puis rend de nouveau 69.

La première sonde ne détaillait pas ses essais Bubblewrap. Un second passage
avec le même paquet et les six phases de `guest.sh` a réussi **115 contrôles
en 195 secondes** avec `VM_RAM_MB=1536`. Il couvre les refus entre comptes,
Bubblewrap dans les unités témoins, le redémarrage, la coupure de la VM et
la réinstallation. Les limites du témoin ARM64 s’appliquent aussi sur x86-64.

**Reste à vérifier**

- Rejouer les deux recettes avec un serveur qui reste actif et ses propres outils.
- Le service n’envoie pas encore `READY=1`. L’unité, de type `notify`, l’exige.
- Avant de publier, il faut fixer la clé officielle et sa rotation, l’adresse de
  téléchargement et les mentions de licence des dépendances Rust du binaire.
