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
`macro-server host` et les opérations sur les comptes et unités réels restent
à raccorder. Les essais du module hôte utilisent des comptes simulés.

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

Les tests demandent Ubuntu 24.04 et Bubblewrap. Sans eux, ils sont ignorés, sauf avec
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

**Reste à vérifier**

- Aucune installation réelle n’a eu lieu. Le démarrage par systemd,
  `LoadCredentialEncrypted`, les limites, la séparation entre UID, le redémarrage de
  la machine et l’effet du profil AppArmor sur Bubblewrap relèvent de Q4, sur les deux
  architectures.
- Le binaire x86-64 n’a pas été compilé. Seul l’empaquetage a été essayé, avec un
  en-tête ELF factice.
- Le service n’envoie pas encore `READY=1`. L’unité, de type `notify`, l’exige.
- Avant de publier, il faut fixer la clé officielle et sa rotation, l’adresse de
  téléchargement et les mentions de licence des dépendances Rust du binaire.
