# Installer Macro Server sur Linux

**Livrable C2 pour le lot 1A.** Ce document couvre le paquet Ubuntu 24.04 LTS, sa
signature et la préparation de l’espace du propriétaire. Il applique le
[contrat des espaces](spaces.md).

> **Recette locale.** Le paquet contient le service personnel et la
> [commande d’association](association.md). Il a été essayé avec un relais de test et
> avec le [service Macro Connect local](../../services/macro-connect/README.md#avec-le-vrai-macro-server),
> toujours avec des comptes fictifs. Macro Connect n’est pas déployé. Aucun
> paquet ni aucune clé de signature officielle ne sont publiés.

## Installer

Sur Ubuntu 24.04 LTS ARM64 ou x86-64, obtenir de l’opérateur la
[commande prête à copier](#générer-la-commande-dinstallation) par un canal de
confiance indépendant du téléchargement. **Il n’existe pas encore de commande
officielle.** Vérifier l’adresse, l’empreinte de la clé de signature, le relais
et la durée de conservation des données après retrait d’un espace.

Coller le bloc entier, parenthèses comprises, dans un terminal avec `curl` et
`sudo`. Il vérifie le SHA-256 de l’installateur avant de demander les droits
d’administration. L’installateur vérifie que le paquet correspond exactement à
la distribution annoncée et contrôle sa signature. Il l’installe, écrit la
configuration et affiche le lien d’association.

Garder le terminal ouvert. Dans Desktop, ouvrir **Paramètres → Macro Connect**,
se connecter au compte propriétaire sur le même relais, puis choisir
**Associer un serveur**. Coller le lien privé du terminal. Confirmer uniquement
si le nom de la machine et les 64 caractères de l’empreinte de l’offre
correspondent à ceux du terminal. L’installation se termine alors seule.
**Ne pas rediriger la sortie ni partager le lien.** Il contient un secret.
Après expiration (15 minutes) ou interruption, relancer `sudo macro-server-setup start`.

### Installation administrée

Avec un `install.sh` déjà vérifié, remplacer les valeurs entre `<>`.

```sh
sudo sh install.sh --from "<adresse>" --fingerprint "<empreinte de la clé>" \
  --relay "https://<relais>" --retention-days <jours>
```

| Option | Rôle |
| --- | --- |
| `--from` | Adresse `https://` ou dossier local de la [distribution](#préparer-une-distribution). L’architecture est choisie automatiquement. |
| `--fingerprint` | Empreinte complète (40 chiffres hexadécimaux) de la clé principale qui doit avoir signé le paquet, directement ou par une sous-clé. |
| `--manifest-sha256` | Empreinte de `SHA256SUMS` en 64 caractères hexadécimaux minuscules. Fournie automatiquement dans le bloc à copier. Facultative en installation administrée avec `--from`. |
| `--keyring` | Trousseau de confiance déjà présent sur la machine. Il remplace celui de la distribution. Avec `--from`, il faut cette option ou `--fingerprint`. Les deux peuvent être réunies. |
| `--relay`, `--retention-days` | Écrivent la [configuration de l’hôte](#configuration-de-lhôte) à la première installation. Toujours ensemble. |
| `--package`, `--signature` | Fichiers locaux, à la place de `--from`. Demandent `--keyring`. |

Avec des fichiers déjà copiés, définir `version` et `arch` (`arm64` ou `amd64`) selon le nom du paquet.

```sh
sudo sh install.sh --package "macro-server_${version}_${arch}.deb" \
  --signature "macro-server_${version}_${arch}.deb.sig" --keyring macro-server.gpg \
  --relay "https://<relais>" --retention-days <jours>
```

[`install.sh`](../../dev/macro-server/install.sh) effectue les opérations suivantes.

1. Télécharger ou copier les fichiers dans un dossier privé. La suite n’utilise que ces
   copies. Seul HTTPS est accepté, y compris après une redirection. Si le bloc
   indique `--manifest-sha256`, vérifier d’abord l’empreinte de `SHA256SUMS`,
   puis celle du paquet sélectionné pour cette architecture.
2. Vérifier la signature avec `gpgv`, fourni avec Ubuntu. Il faut une signature
   unique, d’une clé du trousseau indiqué, ni expirée ni révoquée. L’empreinte de la
   clé est affichée et comparée à `--fingerprint`.
3. Vérifier le nom et l’architecture du paquet. Si l’hôte fonctionne, suivre la
   [mise à jour d’un service actif](#mettre-à-jour-un-service-actif) à la place des
   étapes 4 à 6.
4. Installer avec `apt-get`, qui ajoute les dépendances et refuse une version antérieure.
   Écrire ensuite la configuration demandée, si elle n’existe pas.
5. Préparer l’espace, puis démarrer le service de l’hôte. À la première installation,
   coller le lien privé du terminal dans Desktop et confirmer la machine.
   Le lien expire après 15 minutes. Pour reprendre après expiration ou interruption,
   lancer `sudo macro-server-setup start`. Une association enregistrée est réutilisée.
6. Activer les unités au démarrage de la machine **seulement si
   l’hôte et l’espace se sont déclarés prêts**. Sinon, les arrêter et les désactiver,
   même si elles étaient activées auparavant.

Un refus aux étapes 1 à 3 ne modifie pas la machine. **La clé de confiance est
désignée par `--fingerprint` ou `--keyring`.** L’un des deux doit venir d’une autre
source que le paquet. Le trousseau joint à une distribution ne prouve rien seul.
La publication devra fournir l’empreinte officielle avec la commande d’installation.

Pour vérifier manuellement `install.sh` avant de l’exécuter avec `sudo`,
télécharger aussi `SHA256SUMS` et `SHA256SUMS.sig`, et obtenir le trousseau
de confiance par une autre voie. Dans un dossier contenant uniquement ces
quatre fichiers, vérifier que la sortie indique bien `install.sh: OK`.

```sh
gpgv --keyring ./macro-server.gpg SHA256SUMS.sig SHA256SUMS && sha256sum -c --ignore-missing SHA256SUMS
```

| Code | Sens |
| --- | --- |
| `0` | Installation : l’hôte et l’espace fonctionnent et démarreront avec la machine. Mise à jour : l’hôte fonctionne, avec les espaces actifs auparavant. |
| `1` | Refus ou échec, expliqué sur la sortie d’erreur. |
| `64` | Options ou réglages incorrects. Rien n’est modifié. |
| `69` | Fonction ou contrat indisponible. |
| `75` | Association expirée ou interrompue. Relancer `sudo macro-server-setup start`. |

`apt-get` peut aussi renvoyer son propre code, par exemple `100`.

### Mettre à jour un service actif

La commande est la même, avec ou sans `--relay` et `--retention-days`. Elle installe
la version que propose l’adresse. Il n’y a pas de mise à jour automatique.

```sh
curl --proto '=https' -fsSLO "<adresse>/install.sh" && sudo sh install.sh \
  --from "<adresse>" --fingerprint "<empreinte de la clé>"
```

L’association, la configuration et les données sont conservées. L’hôte et ses espaces
s’arrêtent pendant le remplacement du paquet. **Un travail en cours fait refuser la mise à jour**, car le serveur
interrompt une exécution quand il s’arrête et ne la reprend jamais.

1. **Contrôler sans rien arrêter.** Refuser si une unité démarre ou s’arrête, si un
   espace fonctionne sans l’hôte ou que celui-ci ne le relancerait pas d’après
   `host.db`, si `host.json` manque ou si `apt-get` refuserait le
   paquet. Télécharger les dépendances. Refuser si un espace actif a une exécution
   non terminée, une opération sans reçu ou une échéance réservée. Une base
   illisible entraîne aussi un refus. La fin d’un travail peut mettre cinq secondes
   à être enregistrée. Si le refus suit de peu cette fin, relancer la commande.
2. **Fermer les admissions.** Noter les espaces actifs dans `host/upgrade`, arrêter
   l’hôte, puis suspendre chaque politique ouverte. Un espace suspendu n’admet aucun
   départ et termine ses travaux. Sans politique, il s’arrêterait aussitôt.
3. **Contrôler de nouveau.** Sous le compte de l’espace, l’installateur prend
   le verrou d’écriture SQLite avec `BEGIN IMMEDIATE` sans modifier les données.
   Une admission qui avait lu la politique ouverte doit ainsi terminer sa transaction
   avant le contrôle. Si le verrou reste indisponible après dix secondes ou si un
   travail a été admis entre-temps, la mise à jour est annulée.
   Les politiques sont rétablies, l’hôte redémarre et les espaces n’ont pas été arrêtés.
4. Mettre chaque politique de côté sous le nom `.closed-<SpaceId>`, comme le fait
   l’hôte, pour qu’aucun espace ne redémarre avant lui. Arrêter les espaces, vérifier qu’aucune unité ne reste active, puis installer.
5. **Démarrer l’hôte seul.** Il réécrit les politiques depuis `host.db` et démarre les
   espaces. Un espace suspendu le reste. L’activation des unités au démarrage de la
   machine n’est pas modifiée par l’installateur.

La base est lue avec le compte de l’espace et sans aucune capacité, par `python3`.
S’il manque, un espace actif ne peut pas être mis à jour.

| Interruption ou échec | Résultat |
| --- | --- |
| `apt-get` échoue, paquet encore complet | La version installée redémarre avec les mêmes espaces. |
| Paquet installé en partie | Tout reste arrêté. Corriger l’erreur, puis relancer l’installation. |
| Installateur tué | Relancer l’installation. Elle retrouve les espaces dans `host/upgrade`. |
| Coupure de la machine | L’hôte activé redémarre avec la version présente. Relancer l’installation. |
| Un espace ne redémarre pas | Code `1`. L’hôte et les autres espaces continuent. |

Le paquet refuse d’être remplacé par `apt` ou `dpkg` seuls tant qu’une unité
fonctionne. Il n’y a pas de retour à une version antérieure.

### Configuration de l’hôte

`/etc/macro-server/host.json` contient deux décisions sans valeur par défaut.
Le paquet ne fournit pas ce fichier. `install.sh` l’écrit avec `--relay` et
`--retention-days`, sans jamais remplacer un fichier existant. Si le relais ou la
durée diffèrent des valeurs demandées, l’installation est refusée avant toute
modification. Une clé de remplacement déjà configurée est conservée.

```json
{ "v": 1, "relayOrigin": "https://relay.example", "retentionDays": 30 }
```

- `relayOrigin` : origine HTTPS du relais, en minuscules et sans barre finale.
- `retentionDays` : durée de conservation des données d’un espace retiré, de 1 à 65535.
  Une révocation ou un transfert ne retire pas un espace personnel. Voir
  l’[effacement après la suppression du compte](spaces.md#effacer-les-données-dun-compte-supprimé).
- `replacementPublicKey` (facultatif) permet la [restauration sur place](connect.md#restauration-sur-place).
  Obtenir la clé publique Ed25519 dédiée auprès de l’administrateur du relais
  par un canal de confiance. Inscrire ses 32 octets en base64url sans remplissage.
  Son absence bloque le remplacement et laisse fonctionner la première association.

Le fichier doit appartenir à `root`, qui seul peut le modifier (par exemple `0644`).
S’il manque, l’espace est préparé, rien n’est démarré et l’installation rend `1`.
Créer le fichier, puis exécuter `macro-server-setup start`.

## Contenu du paquet

| Fichier | Rôle |
| --- | --- |
| `/usr/lib/macro-server/macro-server` | Serveur |
| `/usr/sbin/macro-server-setup` | Préparation (`prepare`) de l’espace du propriétaire, démarrage (`start`) de l’hôte et [reprise d’accès](desktop-session.md#reprendre-la-main-sans-autre-appareil) (`recover-access`) |
| `/usr/lib/systemd/system/macro-server@.service` | [Unité](../../dev/macro-server/package/macro-server@.service), une instance par espace |
| `/usr/lib/systemd/system/macro-server-host.socket` et `.service` | [Point d’écoute](../../dev/macro-server/package/macro-server-host.socket) et [service](../../dev/macro-server/package/macro-server-host.service) de l’hôte |
| `/usr/share/doc/macro-server/` | [Mentions de licence](#mentions-de-licence) |
| `/etc/apparmor.d/macro-server` | Autorise ce seul programme à créer les espaces de noms requis par Bubblewrap. La restriction globale d’Ubuntu reste active. |

Pour un relais privé, l’administrateur peut installer ses certificats publics
dans `/etc/macro-server/relay-ca.pem` (PEM, 256 Kio au maximum). Au démarrage,
le client HTTPS du relais utilise exclusivement ces autorités et vérifie le nom
du serveur. En l’absence du fichier, il conserve ses autorités publiques intégrées.
Le répertoire et le fichier doivent appartenir à `root`, sans lien symbolique
ni écriture pour le groupe ou les autres utilisateurs. Le compte de l’espace
doit pouvoir lire le fichier. Un fichier vide ou illisible bloque la connexion.
Ce réglage ne modifie pas les clients des fournisseurs ou des outils.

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

Après cet import, `prepare` contrôle les fichiers existants. `start` passe toujours
par l’hôte et ne démarre jamais un espace lui-même. `prepare` est refusé tant que
l’hôte fonctionne, car il tient le même verrou.

## Service de l’hôte

systemd ouvre `/run/macro-server/host.sock` et transmet l’écoute à
`macro-server host`. Le programme refuse de démarrer sans ce descripteur. Il vérifie
`LISTEN_PID`, `LISTEN_FDS=1` et le type du socket, puis lit la configuration avant
d’ouvrir `host.db`. Il reprend ensuite les transitions enregistrées, démarre les
espaces et envoie `READY=1`.

| Code | Sens | Redémarrage automatique |
| --- | --- | --- |
| `64` | Options incorrectes | Non |
| `73` | Dossier d’état tenu par l’installation ou un autre hôte | Oui |
| `74` | Échec du système ou de `host.db` | Oui |
| `78` | Socket, configuration, installation ou état absent ou invalide | Non |

Une connexion en attente sur le socket peut relancer un service sorti en `78`.
`StartLimitBurst` arrête ces essais après 5 démarrages en 300 secondes. Corriger la cause, puis exécuter
`systemctl reset-failed macro-server-host.socket macro-server-host.service` et
`macro-server-setup start`.

**Reprise.** Les connexions reçues pendant un redémarrage du service attendent dans
le socket. Une demande interrompue peut être répétée. Un espace en échec est signalé
dans le journal sans arrêter l’hôte ni les autres. L’arrêt de l’hôte n’arrête pas
les espaces.

**Blocages évités**

- Un client a trois secondes pour envoyer sa demande et trois pour lire la réponse.
  Ces attentes n’occupent pas l’hôte. Un UID a au plus quatre connexions ouvertes,
  puis reçoit `HOST_BUSY`. Un UID inconnu reçoit `FORBIDDEN` sans être lu.
- L’hôte traite une demande à la fois. Un démarrage ou un arrêt d’unité retarde donc
  les autres demandes, jusqu’au délai de cette unité.
- **Un espace doit envoyer `READY=1` avant sa première demande à l’hôte.** L’hôte
  attend cette notification quand il démarre l’unité. Dans l’ordre inverse, les deux
  s’attendraient jusqu’au délai de démarrage. Pour la même raison, l’unité d’un
  espace ne doit jamais être ordonnée après celle de l’hôte.

## Diagnostiquer un espace

`macro-server diagnose` contrôle un espace sur la machine, même si son service
fonctionne ou si Connect est en panne. Définir `id` avec l’identifiant de l’espace.

```sh
sudo systemd-run --quiet --pipe --wait --collect \
  -p User="ms-$id" -p Group="ms-$id" \
  -p LoadCredentialEncrypted="space-kek:/var/lib/macro-server/keys/$id.cred" \
  -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p LimitCORE=0 \
  -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes -p PrivateNetwork=yes \
  /usr/lib/macro-server/macro-server diagnose \
  --space-id "$id" --root "/var/lib/macro-server/spaces/$id"
```

Comme au démarrage, la commande refuse `root` et le compte d’un autre espace. `systemd-run` fournit la clé du coffre et rend le système de fichiers
non modifiable. Sans clé, le reste du diagnostic fonctionne et `vault.key` reste
`unverified`.

**La commande ne modifie rien.** Elle ne crée, ne migre et ne répare aucun fichier,
ne prend pas le verrou de l’espace et ne contacte ni l’hôte, ni Connect, ni un
fournisseur. Elle n’affiche aucun chemin, identifiant, compte ou secret.

| État | Sens |
| --- | --- |
| `ok` | Constaté pendant ce diagnostic. |
| `defect` | Défaut constaté. |
| `unverified` | Hors de portée de la commande, ou contrôle non tenté. La ligne donne la raison. |
| `unknown` | Contrôle tenté sans conclusion, par exemple pendant une modification. |

| Contrôle | Ce qu’il établit | Ce qu’il n’établit pas |
| --- | --- | --- |
| `policy` | Politique de l’hôte valide. Un refus laisse la base et le coffre fermés. | |
| `sqlite.*` | Appartenance à l’espace, historique des migrations et `integrity_check`, limité à 10 secondes. | L’état d’un journal à récupérer. Seul un démarrage peut le faire. |
| `storage.free` | Espace libre sur le volume de données, avec le seuil de 512 Mio appliqué aux départs. | La taille des sauvegardes futures. |
| `runs.completed` | Nombre d’exécutions avec date de fin. | La présence de leurs [dossiers archivés](engine.md#plafonds-et-nettoyage-du-stockage). |
| `operations` | Nombre d’opérations au résultat incertain, à vérifier avant toute répétition. | Leurs effets externes. |
| `vault.*` | Format des fichiers et déchiffrement de chaque entrée avec la clé. | La validité d’un secret chez son fournisseur. |
| `association` | Même compte que chez l’hôte, droits de moins de 24 heures, clé d’instance enregistrée. | L’état du côté de Connect (`association.relay`). |
| `models` | Déclarations personnelles et modèle par défaut valides, correspondance avec les destinations actives et les entrées du coffre, ou limite Macro AI d’un invité. | La réponse du fournisseur (`models.provider`). |
| `service` | Le processus du service tient le verrou, d’après `/proc/locks`. | Son arrêt : un processus peut ne pas être visible. |
| `confinement.service` | Le service n’a aucune capacité et ne peut pas en acquérir. | Les autres limites de l’unité. |
| `confinement.sandbox` | Bubblewrap démarre depuis cette commande. | Son démarrage depuis le service. |
| `confinement.tools` | Rien : toujours `unverified`. | Seccomp, Landlock et limites, qui demandent un outil lancé par le service. |

| Code | Sens |
| --- | --- |
| `0` | Aucun défaut constaté. **Lire aussi les lignes `unverified`.** |
| `1` | Au moins un défaut. Un espace pas encore associé rend ce code après sa première ouverture. |
| `64` | Options incorrectes. |
| `75` | Aucun défaut, mais au moins un résultat `unknown`. Relancer le diagnostic. `confinement.sandbox` peut le rester si les limites de la commande bloquent Bubblewrap, ce qui ne dit rien du service. |
| `78` | Identité ou racine refusée, sans rapport. |

Les [tests](../../src-tauri/crates/macro-server/tests/diagnose.rs) comparent toute
l’installation avant et après chaque diagnostic, y compris pendant une écriture et
avec les fichiers laissés par un arrêt forcé. Sur Ubuntu 24.04 ARM64 en VM, la commande `systemd-run` ci-dessus a lu la clé
fournie par systemd avec le paquet installé. Avant association, elle a renvoyé
le code 1 et signalé l’association manquante. L’empreinte de la base est restée
identique. Le coffre vide ne permettait pas de confirmer la clé.

## Construire et signer

Construire sur Ubuntu 24.04 pour l’architecture de la machine.

```sh
bun dev/macro-server/build-package.mjs --output dist/macro-server
```

`--binary <programme>` empaquette un binaire déjà compilé, y compris pour l’autre
architecture. Le script déduit l’architecture et les dépendances du programme. Il
refuse la simulation `reference`, une bibliothèque imprévue ou une glibc plus récente
que celle d’Ubuntu 24.04. À binaire et date identiques, le paquet est identique.

Argentic compile séparément son utilitaire Linux de confinement des commandes.
Si le compilateur de cet utilitaire ne trouve pas la bibliothèque standard Rust
ou l’éditeur de liens de la cible, la compilation du serveur peut se terminer
avec un avertissement. Les rapports ordinaires fonctionnent alors, mais le
serveur refuse une commande directe avec `capability_unavailable`.

Avant l’empaquetage et lors du contrôle d’une distribution, Macro cherche
le diagnostic propre à l’utilitaire dans un segment chargeable d’un exécutable
ELF embarqué de la même architecture. En cas de refus, vérifier la cible Rust,
son éditeur de liens et les bibliothèques accessibles à l’appel direct à
`rustc` lancé par Argentic. Les options de Cargo seules peuvent ne pas lui
parvenir. Recompiler dans un répertoire de sortie neuf. Avant de distribuer,
vérifier aussi [l’exécution de la commande dans le service installé](connect.md#recette-du-service-sous-systemd).

La compilation remplace les chemins du dépôt et du cache Cargo par `/macro`
et `/cargo` pour Rust et pour les dépendances C ou C++. Cela couvre notamment
les noms de fichiers des assertions de Tree-sitter. Le contrôle refuse un
binaire qui contient encore le chemin local du dépôt ou du cache configuré,
ou les chemins usuels des sources et dépôts sous `.cargo`. En cas de refus,
recompiler avec le script avant de signer.

Le script ne signe rien.

### Mentions de licence

[`licenses.mjs`](../../dev/macro-server/licenses.mjs) les tire de `Cargo.lock` et des
sources utilisées par Cargo, pour l’architecture du paquet.

| Fichier dans `/usr/share/doc/macro-server/` | Contenu |
| --- | --- |
| `copyright` | Licence de Macro, adresse des sources et commit de construction |
| `third-party-licenses.txt` | Dépendances Rust, leurs versions, licences et sources, puis chaque texte une seule fois |
| `rust-standard-library.html` | Mentions de la bibliothèque standard, fournies avec le compilateur |

La construction échoue si une licence ne figure pas dans la liste relue du script, si un texte manque
ou si le compilateur ne contient pas ses mentions. `uuid-simd` et `vsimd` sont
publiés sans texte de licence. Leur copie vient des sources étiquetées `v0.8.0` et
se trouve dans [`licenses/`](../../dev/macro-server/licenses/nugine-simd-0.8.0.txt).

Avec `--binary`, le programme doit venir du même commit et du même compilateur que le dépôt. Le script ne
peut pas le vérifier. Ce contrôle automatique ne remplace pas une relecture juridique.

### Préparer une distribution

Pour une version destinée à la diffusion, suivre dès le départ la
[procédure hors ligne](distribution.md). Elle distingue la recette de la
candidature officielle et fixe les valeurs à faire approuver avant signature.

Construire les deux paquets depuis le même commit, sans modification locale, puis les réunir :

```sh
bun dev/macro-server/distribution.mjs prepare --output dist/macro-server-release \
  "macro-server_${version}_amd64.deb" "macro-server_${version}_arm64.deb"
```

[`distribution.mjs`](../../dev/macro-server/distribution.mjs) exige les deux
architectures, la même version, le même commit et les mentions de licence. Il
contrôle aussi chaque exécutable extrait avec `readelf` (paquet `binutils`),
y compris la correspondance avec l’architecture annoncée. Il ajoute `install.sh`
et `SHA256SUMS`. Il ne crée aucune clé, ne signe rien et n’envoie rien.

Le responsable de la publication signe ensuite dans ce dossier, puis exporte la clé
publique, sans armure ASCII :

```sh
for file in SHA256SUMS macro-server_*.deb; do gpg --local-user "<empreinte>" --detach-sign "$file"; done
gpg --export "<empreinte>" > macro-server.gpg
```

Contrôler enfin le dossier avant tout envoi. La commande refuse un fichier manquant,
modifié ou imprévu, une signature d’une autre clé et un trousseau contenant une clé privée :

```sh
bun dev/macro-server/distribution.mjs check --fingerprint "<empreinte>" dist/macro-server-release
```

Conserver les noms exacts, dont le `~` d’une préversion. Réserver un chemin
immuable par version. Pour vérifier aussi les décisions de diffusion et
la commande, [préparer et contrôler la fiche de version](distribution.md#préparer-puis-contrôler).

### Générer la commande d’installation

Pour un essai isolé depuis la racine du dépôt, renseigner les quatre paramètres pour
la distribution signée. Choisir une adresse HTTPS propre à la version et une
origine de relais identique à celle configurée dans Desktop, en minuscules,
sans barre finale ni port 443 explicite. La durée de conservation des données
d’un espace retiré se choisit entre 1 et 65 535 jours.

```sh
bun dev/macro-server/distribution.mjs command --from "<adresse HTTPS>" \
  --fingerprint "<empreinte principale en 40 caractères hexadécimaux majuscules>" \
  --relay "https://<relais>" --retention-days <jours> dist/macro-server-release
```

Le générateur refait les contrôles de `check`. Le bloc reprend le SHA-256
de l’installateur et celui du manifeste signé pour les deux architectures.
Même une autre version signée par la même clé est alors refusée.
Le générateur affiche uniquement le bloc à transmettre
au propriétaire. Il ne consulte aucune adresse et ne publie rien. Vérifier
séparément que les fichiers servis correspondent à ce dossier avant de diffuser
le bloc. Le régénérer dès que l’installateur ou l’un des deux paquets change.

### Essayer la commande dans une machine vierge

Sur chaque architecture, utiliser les [prérequis du banc de service](connect.md#recette-du-service-sous-systemd)
et une image Ubuntu 24.04 de même architecture que l’hôte. Donner le dossier
signé complet, l’empreinte publique de confiance et le chemin de l’image.

```sh
bash dev/macro-server/system-test/service.sh --distribution \
  dist/macro-server-release "<empreinte>" "<image Ubuntu 24.04>"
```

Le banc vérifie les deux paquets et le manifeste avant le démarrage de la
machine virtuelle. Le serveur de téléchargement HTTPS et le relais Connect
écoutent ensuite sur la boucle locale de la VM. L’utilisateur Ubuntu y exécute
le bloc produit par `distribution.mjs command`, avec son propre appel à `sudo`.
Le banc contrôle l’empreinte de l’installateur, les instructions du terminal
et la correspondance entre l’empreinte de l’offre et le lien privé. Il poursuit
jusqu’au rapport et aux essais de reprise du scénario Connect.

Ce passage réutilise les contrôles de Connect. Le compter séparément de la
recette système. La durée de 30 jours et le compte de test n’engagent que la
VM. La clé privée de signature n’est nécessaire ni sur l’hôte de test ni dans
la VM.

## Tests

```sh
TMPDIR=/dev/shm MACRO_SERVER_REQUIRE_SANDBOX=1 bun test --timeout=30000 ./dev/macro-server/package.test.ts
```

Exécuter `bun install` d’abord. Les tests d’installation demandent Ubuntu 24.04 et Bubblewrap.
Sans eux, ces tests sont ignorés, sauf avec la variable ci-dessus.
Pour les seuls contrôles de distribution sous Linux, avec GnuPG, `dpkg-deb` et `readelf` :

```sh
(cd dev/macro-server && bun test --timeout=30000 ./package.test.ts -t '^distribution |only literal HTTPS')
```

Les tests fonctionnent sans droits `root` et sans réseau.
`MACRO_SERVER_TEST_BINARY=<programme>` ajoute l’ouverture de l’espace préparé par un
vrai serveur. Le compilateur `cc` sert à construire une
[bibliothèque de test](../../src-tauri/crates/macro-server/tests/support/owners.c)
qui présente au processus les propriétaires enregistrés par le faux `chown`. Le programme et le paquet ne la contiennent pas.

Chaque test d’installation installe un paquet factice, signé par une clé jetable, dans une
[racine temporaire](../../dev/macro-server/sandbox.ts). `apt-get`, `dpkg`, `gpgv` et
`useradd` y sont réels. `systemctl`, le chargement AppArmor et les changements de
propriétaire sont simulés. `systemd-creds` est réel, mais utilise sa clé nulle.

Les résultats datés ci-dessous décrivent les paquets testés à ces dates.
Les mentions du code 69 avant association concernent les anciens binaires.
Le service actuel refuse un espace en attente avec le code 78 et le script
d’installation lance la procédure d’association.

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
| Installation | Paquet modifié et autre clé refusés sans rien installer. Code 69, unité désactivée, même identifiant et même clé à la répétition. | `start` rend 0 et active l’unité. Une installation était alors refusée tant qu’un espace fonctionnait. |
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
  d’en créer un deuxième. L’hôte ne le connaît pas.
- La coupure tue la machine virtuelle au repos. La perte de blocs sur le disque et une
  coupure pendant une écriture ne sont pas couvertes.
- La machine virtuelle n’a pas de TPM. `systemd-creds` y signale que sa clé
  (`/var/lib/systemd/credential.secret`) est sur un support non chiffré. Une copie
  complète du disque permet donc de déchiffrer la clé du coffre.
- Une unité activée qui rend 69 laisse la machine à l’état `degraded` au démarrage.

Le même jour, les 28 tests sous Bubblewrap ont réussi avec ce binaire, sur tmpfs et avec
`--timeout=30000`. Un premier passage sur le disque très chargé avait dépassé le délai
par défaut de 5 secondes dans 14 tests.

### Recette du service de l’hôte

**Résultat du 23 décembre 2026 : 147 contrôles réussis, aucun échec, en 177 secondes**,
dans la même VM ARM64. Le paquet contient un binaire compilé en mode debug, puis allégé
de ses symboles. L’hôte est le vrai programme. L’espace qui reste actif est le témoin.

- Sans configuration, l’installation prépare l’espace et ne démarre rien.
- L’hôte importe l’espace, écrit sa politique, démarre et active son unité.
- `space.self` et `space.bind` répondent au compte du propriétaire. `root`, un autre
  espace et un utilisateur ordinaire sont refusés.
- La réponse arrive en moins de 1,5 seconde à côté de trois clients silencieux du même compte.
- Après `SIGKILL` de l’hôte, une demande envoyée pendant son redémarrage aboutit, et
  l’espace continue sans redémarrer.
- Après redémarrage puis coupure de la VM, l’hôte revient seul et conserve
  l’association. Il répond même si l’espace rend 69.
- Dans les limites de l’unité de l’hôte, les outils créent et suppriment un compte,
  scellent une clé et prouvent le filtrage réseau. Un script remplace ici l’hôte :
  aucun invité n’a été créé par le vrai programme.

### Transfert hors ligne entre deux machines virtuelles

Avec le paquet et l’image Ubuntu vérifiée de la recette Q4, exécuter

```sh
bash dev/macro-server/system-test/run.sh --recovery dist/macro-server/macro-server_*_"$arch".deb "$image"
```

Le 23 décembre 2026, les 59 contrôles ont réussi en 179 secondes sur ARM64
avec le binaire de développement de `75cffe97a`. Le paquet optimisé de
`88ad12c41` a également réussi les 59 contrôles en 113 secondes. La première VM sauvegarde
son espace sous le compte Linux du propriétaire puis s’éteint. La seconde
démarre sur un disque vierge. Le banc vérifie que les identifiants des
machines et des espaces diffèrent. Seule la sauvegarde passe de l’une à l’autre.

Sur la cible, la restauration intervient après la préparation du compte,
**avant la première ouverture de la base**. Le contrôle retrouve un fichier
de configuration synthétique et vérifie que la clé de la cible reste identique.
Le vrai service rouvre la base et rend 69. Le diagnostic confirme que la base
appartient au nouvel espace et que la reprise attend une nouvelle association.

La base source contient un état synthétique préparé sous le compte de l’espace.
La commande de restauration signale une ancienne instance, un travail interrompu
et une commande sans reçu. À la réouverture puis après redémarrage de la VM cible,
le banc vérifie que le travail reste en quarantaine, que le mandat est révoqué
et que la commande conserve `OUTCOME_UNKNOWN`. Il contrôle aussi la réservation
de l’échéance, le nouveau chemin du dossier de travail et le contenu du rapport.

Ces deux machines ne sont pas associées à Connect. Une [autre recette](../../dev/macro-server/relay/attestations.md#transfert-entre-deux-machines-associées)
associe les deux VM au relais local, révoque la source et vérifie le départ unique.

### Recette de la mise à jour en activité

Le 23 décembre 2026, **214 contrôles ont réussi** dans une VM Ubuntu 24.04.5
ARM64, dont les 11 contrôles du diagnostic avant association et les contrôles
réseau des invités. Le paquet inclut le filtrage des adresses de l’hôte,
avec le binaire optimisé de `3379bc924`. La recette a duré 228 secondes. La mise à
jour utilise le même programme sous un numéro supérieur. L’hôte est le vrai programme. Le
propriétaire actif et l’invité suspendu sont des témoins, et l’invité est inscrit à la main
dans `host.db`.

- Les deux témoins confirment que systemd retire les huit variables de proxy
  injectées pour le test et conserve la variable de contrôle.
- Dans la VM seulement, la recette installe `libnss-resolve` et `nftables` puis ajoute
  `192.0.2.7/32` à l’interface locale avant de lancer les espaces. Cette adresse
  de documentation est hors des plages privées. L’envoi local réussit sous le
  compte propriétaire et échoue sous le compte invité. Le témoin invité résout
  `_localdnsstub` sans exception IP. Le redémarrage suivant retire cette adresse.
  Après la mise à jour, la VM ajoute à chaud `192.0.2.8` et `2001:db8::8`.
  Un envoi UDP sous l’UID de l’invité, hors du groupe de contrôle, échoue pour
  les deux adresses. Le propriétaire réussit les deux envois. Après suppression
  de la table de l’invité et arrêt forcé du témoin, systemd rétablit le filtre
  sans supprimer une table indépendante. Les [limites du filtrage](spaces.md)
  restent applicables.
- Trois contrôles portent sur le remplacement via le socket de l’hôte.
  Sans preuve, le remplacement est invalide. Avec une
  preuve non vérifiée, il est refusé. L’instance initiale reste active.
- `dpkg` seul, une version antérieure, un travail en cours et un espace inconnu de
  l’hôte sont refusés. Les processus, les politiques et `host.db` restent identiques.
- Un travail ajouté après l’arrêt de l’hôte annule la mise à jour sans arrêter les espaces.
- Une mise à jour réussie garde identités, clés, politiques, suspension et association.
  Chaque espace démarre une seule fois.
- Installateur tué avant `apt-get`, puis coupure de la VM : l’hôte relance les deux espaces,
  l’invité reste suspendu et la mise à jour suivante aboutit.

Les tests sous Bubblewrap ajoutent un arrêt forcé de l’installateur à quatre étapes, un arrêt
forcé de `dpkg` et les échecs d’`apt-get`, de l’hôte ou d’un espace.

**Ce que cette recette ne prouve pas**

- Les espaces actifs sont des témoins et les travaux en cours des lignes ajoutées à leur
  base, sans moteur ni planificateur. La [recette du service](connect.md#interruptions-et-mises-à-jour-pendant-un-appel)
  refait ces essais avec le vrai service. Elle a révélé que l’installateur interrompait un
  travail admis pendant la fermeture des admissions, puis annonçait une mise à jour
  réussie. `install.sh` suspend désormais les espaces avant son dernier contrôle.
  Avec cette correction, `run.sh` a réussi 215 contrôles sur ARM64.
- Aucune migration de `macro.db` ou `host.db` entre deux versions n’est essayée. Un échec
  après une migration ne permettrait pas de revenir à l’ancien programme.
- Une échéance qui tombe pendant l’arrêt n’est pas rattrapée, selon la règle du
  planificateur. L’installateur ne prévient pas si elle est proche.
- La VM n’est pas coupée pendant l’écriture des fichiers par `dpkg`.

### Recette x86-64

Sur Ubuntu 24.04 sous KVM, les deux scénarios de `run.sh` ont réussi avec le
paquet `macro-server_0.1.8_amd64.deb` de `7ceafdb7d`. La compilation en mode
release a utilisé Rust 1.95.0 hors ligne et une archive locale d’Argentic
`30bdfa2` pour les trois dépendances. Les VM utilisent le noyau
`6.8.0-155-generic` avec QEMU 10.2.1.

| Scénario | Contrôles réussis | Durée |
| --- | ---: | ---: |
| Installation, isolation, redémarrage, coupures, mise à jour et suppression | 214 | 343 s |
| Transfert hors ligne entre deux VM et redémarrage de la cible | 59 | 193 s |

Le filtrage IPv4 et IPv6 tient lors de l’ajout d’adresses à chaud et les
règles nftables sont rétablies après l’arrêt forcé de l’invité. Après le
transfert, le travail interrompu reste en quarantaine. Comme sur ARM64, ces
scénarios utilisent des témoins pour les espaces actifs. Les 42 tests Bun
réservés à Ubuntu 24.04 ont été ignorés sur l’hôte Ubuntu 26.04.

Empreinte SHA-256 du paquet de recette
`65a5f8f6c625e7bafa81c4cc71b110b937a354508da27892052244d5b219a0a0`.

La [recette du service sous systemd](connect.md#recette-du-service-sous-systemd)
a ensuite réussi **95 contrôles en 341 secondes** sur Ubuntu 24.04.5 x86-64.
Elle utilise un autre paquet `0.1.8`, issu de `9b39eb7a7` avec Argentic
`30bdfa2`, Rust 1.95.0 et Bun 1.3.14. Un adaptateur Cargo temporaire a permis
d’exécuter `service.sh` sans modifier le script dans le conteneur de compilation.
Après redémarrage de la VM, le programme de recette retrouve les deux fournisseurs
fictifs et la déclaration MCP.

Empreinte SHA-256 du paquet utilisé pour le service
`7f841554081b4a295d54e01f186b86a8d5a2d6401638c984a585155279c85e51`.

#### Recette antérieure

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

### Service installé et mise à jour

La [recette du service installé](connect.md#recette-du-service-sous-systemd)
a depuis vérifié sur ARM64 l’association, la mise à jour signée d’un espace
actif, le redémarrage de la VM et la relecture du coffre. Le service du paquet
émet lui-même `READY=1`.

Sur x86-64, la révision Macro `780845a55` avec Argentic `30bdfa2cc` a été
compilée nativement en paquet `macro-server_0.1.8_amd64.deb`. Dans des VM
KVM Ubuntu 24.04, les sept phases de `service.sh` ont réussi en 224 secondes
avec le service installé. Les huit phases de `run.sh` ont réussi en 359 secondes.
Cette révision précède la seconde VM consacrée aux rapports.

Avec Macro `ceb0d2952` et la même révision d’Argentic, la compilation native
a pris 4 min 15 s. Sous Ubuntu 24.04.5 x86-64 avec KVM, la version étendue de
`service.sh` a réussi ses 158 contrôles en 408 secondes (code de sortie 0).
La première VM a passé les 103 contrôles du service installé. La seconde a
passé les 55 contrôles des rapports et de la planification, dont la suspension,
la reprise et le départ hors ligne sans doublon à la reconnexion.

Le paquet natif de Macro `9bc2fad53` avec Argentic `eda18da2` a également
passé les 103 contrôles du service et les 55 contrôles des rapports en 390
secondes sur x86-64. Cet essai précède les scénarios d’interruption en
activité et de transfert entre deux machines associées.

Sous Ubuntu 24.04.5 x86-64 avec KVM, le paquet recompilé depuis Macro
`02b0eb898` avec Argentic `eda18da2` a passé les 91 contrôles de résilience
en 303 secondes et les 68 contrôles de transfert entre deux VM associées
en 492 secondes. L’empreinte SHA-256 de `macro-server_0.1.8_amd64.deb` est
`e0367a6726700c413d62e8a122fa6140d8cc54f16221cadbd6747c119d25e53d`.

Sur Ubuntu 24.04.5 x86-64, le paquet 0.1.8 de `b1a32d0dd` avec Argentic
`eda18da2` a été compilé en 5 min 18 s. Le [transfert entre deux VM](../../dev/macro-server/system-test/transfer.md)
avec `--connect` a passé 68 contrôles en 464 secondes, sans double départ après
redémarrage. Cette version précède le retrait automatique et le nouvel installateur.

Sur la même révision, `ONLY=connect` a passé 69 contrôles sur 75. Après le
redémarrage du serveur, le rapport était dans l’inventaire, mais le banc exigeait
un déploiement avant de pouvoir actualiser Operate (`no deployment`). La révocation
n’a pas abouti et le lancement suivant a été accepté. Les 137 tests Bun de Desktop et
du relais ont réussi. L’IPC natif de Desktop reste à vérifier faute de mémoire.

Sur Ubuntu 24.04.5 x86-64, la révision `78ee13414` avec Argentic `eda18da2`
a produit le paquet non signé `macro-server_0.1.8_amd64.deb` avec ses mentions
de licence. Les métadonnées Cargo hors ligne étaient limitées à la cible Linux
x86-64. Empreinte SHA-256 du paquet
`75d338aa6efb407892a1163f67b3d7d06bc7226288761f16366acac1b2f9d5c7`.

| Recette | Contrôles réussis | Durée |
| --- | ---: | ---: |
| `ONLY=service` | 113 | 215 s |
| `ONLY=connect` avec lien temporaire | 89 | 254 s |
| `transfer.sh --in-place` | 69 | 299 s |
| `transfer.sh --connect` | 68 | 371 s |

Le premier démarrage de Connect a échoué avant les contrôles. Le banc compilé
cherchait les schémas de compte un niveau trop haut. Un lien temporaire dans
la VM a permis de confirmer la correction `922378dc6`. Après le crash, le mandat
a été renouvelé, le rapport retrouvé et Operate a retrouvé le serveur en ligne.
Le banc place désormais les fichiers compilés un niveau plus bas et vérifie
le chargement des schémas avant de démarrer la VM.

Sur la même plateforme, les cinq scénarios suivants ont utilisé le même paquet
`macro-server_0.1.8_amd64.deb` avec licences, issu de Macro `c116de746` et
d’Argentic `eda18da2`. Son empreinte SHA-256 est
`b5c2fa869002a029593925a3cc1c4095112ee1f39c4ae76e8efd7d230cba2ca0`.
Connect a démarré sans lien temporaire.

| Recette | Contrôles réussis | Durée |
| --- | ---: | ---: |
| `ONLY=connect` | 89 | 255 s |
| `ONLY=service` | 113 | 215 s |
| `transfer.sh --in-place` | 69 | 249 s |
| `transfer.sh --connect` | 68 | 320 s |
| `run.sh` | 215 | 342 s |

Sur ces 554 contrôles, celui qui recherche les refus de renouvellement dans
le journal utilisait encore l’ancien libellé. La demande de renouvellement et
la récupération du rapport après redémarrage ont été vérifiées séparément.
La purge APT conserve les comptes Linux et les données de l’espace. La recette
Connect exerce le retrait d’accès, sans suppression définitive du compte.

Après correction du contrôle du journal dans `9e32acb98`, la recette
`ONLY=connect` a de nouveau réussi ses 89 contrôles en 557 secondes sur
Ubuntu 24.04 x86-64. Les 6 contrôles d’installation, 12 d’association et
71 de Connect incluent la vérification `renewals refused: 0`. Cette reprise
couvre un sous-ensemble des 554 contrôles précédents.

Le paquet précédent était indisponible. Le paquet reconstruit hors ligne avec
les licences et la même révision d’Argentic a pour empreinte SHA-256
`3051031955dba76df4bc6446f54c74dc1b2286f50bf26b052a7926d2245f9ff7`.
Le code du serveur est inchangé entre les deux recettes.

### Installation et mise à jour en une commande

Le 25 décembre 2026, sur Ubuntu 24.04.5 ARM64 en VM, `service.sh` a installé le paquet
depuis une adresse HTTPS locale, avec une clé et un certificat jetables. Le binaire est
compilé en mode release depuis `b1a32d0dd`. Seule la seconde ligne utilise `run.sh`.

| Machine | Contrôles réussis |
| --- | ---: |
| Service installé, mise à jour et redémarrage | 113 |
| Paquet, isolation, coupures et suppression | 215 |
| Interruptions et mises à jour pendant un appel | 97 |
| Rapports et planification | 61 |
| Macro Connect local | 81 |

- Un certificat inconnu, une redirection vers HTTP et une autre clé que celle annoncée
  sont refusés sans rien installer.
- La commande écrit `host.json`, affiche un seul lien et rend `0` après la confirmation.
- La mise à jour par la même adresse conserve la configuration, la clé et
  l’association, sans nouveau lien. Un autre relais est refusé sans arrêter le service.

Deux courses de la recette ont été corrigées, sans changer le serveur. Si Macro Server
était tué pendant la première lecture d’Operate, le Desktop simulé ne relisait jamais et
la machine Macro Connect échouait sur 6 contrôles (`no deployment`). Perdre cette lecture
volontairement reproduit l’échec avec l’ancien banc, pas avec le nouveau. Dans `run.sh`,
l’attente après `SIGKILL` pouvait finir avant le redémarrage de l’unité.

Les tests sous Bubblewrap couvrent les deux architectures pour la distribution, les
mentions et le choix du paquet. La recette x86-64 ci-dessus couvre le paquet amd64 avec mentions.

### Recette consolidée ARM64

Le 25 décembre 2026, les neuf scénarios exécutés séparément ont validé
840 contrôles sous Ubuntu 24.04.5 LTS avec KVM, le noyau 6.8.0-155 et systemd 255.4.
Le paquet `macro-server_0.1.8_arm64.deb` a été compilé en mode release à partir de
Macro `d552757aa` et d’Argentic `eda18da28`. Les trois fichiers de licence ont été
vérifiés. Son empreinte SHA-256 est
`b4e791fe795ed41b3bd5298a5121ba0db216411c64fb9401dfc5cf19757182d0`.

| Scénario | Contrôles réussis |
| --- | ---: |
| Service installé | 113 |
| Rapports | 61 |
| Résilience | 97 |
| Connect local | 89 |
| Installation et mise à jour | 215 |
| Restauration hors ligne | 60 |
| Transfert standard | 68 |
| Restauration sur place | 69 |
| Transfert Connect | 68 |

Deux exécutions groupées se sont interrompues avec le code 143. Connect a échoué
une fois au démarrage du relais et une fois à la relecture du déploiement dans
Operate. La cause reste inconnue. Le dernier passage sur le banc d’origine a
validé les 89 contrôles, dont la révocation, la récupération du reçu et le refus
de lancement.

Deux courses ont ensuite été reproduites isolément, sans pouvoir les attribuer
avec certitude aux échecs de cette recette. Le routeur pouvait prendre le port
libéré par la sonde de Connect (`EADDRINUSE`). Le banc ouvre désormais le
routeur avant de choisir le port de Connect. Par ailleurs, Desktop peut être
en ligne alors que la première lecture d’Operate est encore en cours. Si elle
est interrompue, la relecture peut attendre ce même résultat et échouer.
Le banc vérifie désormais la présence du déploiement en ligne avant le
`SIGKILL` de Macro Server, puis à nouveau après son redémarrage.
Avec ce contrôle supplémentaire, un passage de Connect en VM ARM64 a validé
90 contrôles en 223 secondes avec un paquet de développement compilé localement.
Ce passage ne requalifie pas le paquet release indiqué plus haut.

La VM a confirmé le retrait du compte et la fermeture des accès. Seuls les tests
Rust avec horloge simulée ont vérifié la purge à échéance après suppression
définitive du compte.

### Recette consolidée x86-64

Le 25 décembre 2026, sur Ubuntu 24.04.5 LTS en VM KVM jetables, les neuf
scénarios ont validé 840 contrôles en 2 724 secondes. Le paquet avec licences
`macro-server_0.1.8_amd64.deb` provient des mêmes révisions que le paquet ARM64
ci-dessus, Macro `d552757aa` et Argentic `eda18da28`. Son empreinte SHA-256,
vérifiée avant chaque recette et après la dernière, est
`201c83712a769f2c82fb0b5c6165f89cc92e5471f7d80da9563e1be2662c51d4`.

| Recette | Contrôles réussis | Durée |
| --- | ---: | ---: |
| Service (113), Connect (89), rapports (61) et résilience (97) | 360 | 1 023 s |
| Installation et mises à jour | 215 | 338 s |
| Restauration sur place | 69 | 364 s |
| Transfert Connect | 68 | 378 s |
| Transfert standard | 68 | 389 s |
| Restauration après réinstallation | 60 | 232 s |

Le journal ne signale aucun refus de renouvellement. La recette vérifie aussi
la reprise d’accès, la restauration des configurations MCP et la récupération
des rapports après redémarrage.

La génération hors ligne des licences a utilisé les métadonnées Cargo filtrées
pour Linux x86-64. Une VM seule disposait de 1 536 Mio. Les transferts à deux VM
ont utilisé 1 152 Mio par VM et des délais portés à 75 et 140 secondes.
La recette ne compile pas Desktop. Sur les deux architectures, les paquets
de `d552757aa` précèdent les changements OAuth et MCP, le contrôle supplémentaire
d’Operate et la prise en charge de `completionCheck`.

### Commandes sous systemd sur ARM64 et x86-64

Le 25 décembre 2026, les neuf scénarios en VM KVM Ubuntu 24.04 ont validé
855 contrôles par architecture, sans échec. La série a duré 25 min 35 s sur
ARM64 et 44 min 47 s sur x86-64. Les deux paquets non signés ont été compilés
en mode release avec les licences à partir de Macro `c6249d90b` et d’Argentic
`25cba5eb`. Chaque architecture a conservé le même paquet pour les neuf essais.

| Paquet | Empreinte SHA-256 |
| --- | --- |
| `macro-server_0.1.8_arm64.deb` | `db085b182fd83fdd477cc6b7aba2779cf952906609cdf07d2c95274cd527bf9d` |
| `macro-server_0.1.8_amd64.deb` | `07aaeeab2dd32b0ddb80c169ac3bd39c318bff1f103d22a6d9da56eba67f2149` |

| Scénario | Contrôles par architecture | ARM64 | x86-64 |
| --- | ---: | ---: | ---: |
| Service installé | 113 | 141 s | 416 s |
| Connect local | 90 | 223 s | 297 s |
| Rapports | 75 | 104 s | 175 s |
| Résilience | 97 | 179 s | 240 s |
| Installation et mises à jour | 215 | 207 s | 344 s |
| Récupération hors ligne | 60 | 120 s | 214 s |
| Transfert standard | 68 | 170 s | 406 s |
| Restauration sur place | 69 | 187 s | 255 s |
| Transfert Connect | 68 | 203 s | 340 s |

Par rapport aux 840 contrôles précédents, Connect vérifie aussi la lecture
d’Operate avant la panne simulée. La [recette des rapports](connect.md#recette-du-service-sous-systemd)
du banc `c3db4013f` ajoute 14 contrôles. Le seul accord réseau ne suffit pas
pour publier la commande. Après les deux accords, la publication ne déclenche
aucune exécution. Le lancement explicite produit le rapport `write denied`
et aucun fichier témoin n’apparaît dans les dossiers de travail.

Les 26 tests préparatoires d’Argentic sur l’hôte Ubuntu 26.04 x86-64 ont
réussi séparément. Ils sont exclus du décompte des contrôles du paquet.

Sur ARM64, après la coupure simulée, systemd signale `degraded` dans la VM. L’association
incomplète est bien refusée avec le code 78 sans relance, et les deux unités
hôtes sont actives. Le journal ne permet pas de recenser les unités en échec.

### Distribution de recette du 26 décembre 2026

La [recette du parcours personnel](recette-parcours-personnel.md) utilise
Macro `156f1dac6`, Argentic `25cba5eb` et Rust 1.95.0. Sur ARM64, la compilation
native a eu lieu sous Ubuntu 24.04.5. Sur x86-64, elle a eu lieu dans un
conteneur Ubuntu 24.04.5 sur un hôte Ubuntu 26.04.1. Le nouveau manifeste
associe le paquet x86-64 natif au paquet ARM64 et à l’installateur de la
première recette.

| Fichier de recette | Empreinte SHA-256 |
| --- | --- |
| `macro-server_0.1.8_arm64.deb` | `d01eaf8f15934d2363d63eab71c6ded9e81333d1c1ec19ebbc2bb11ff752d019` |
| `macro-server_0.1.8_amd64.deb` | `3343b750d9e4cc23ef24f60fd457fb7df6316e319108e97760d6571fc7728c5d` |
| `install.sh` | `39742affaad6d1922ab430782c9d7002a2fd8337bc69743a093ac99a9866e6cc` |
| `SHA256SUMS` | `b7c8f2d228609ba7b6192bf6e009b6db7b94864b80ab1e2b2eeae320080be92d` |

Les contrôles ont vérifié l’architecture des exécutables, les dépendances
et les trois fichiers de licence. Les mentions couvrent 285 dépendances
externes sur ARM64 et 286 sur x86-64. Les sept chemins C de Tree-sitter
commencent désormais par `/cargo`. Les anciens exécutables contenant un
chemin de compilation local ont été refusés avant la signature.

L’empreinte du paquet x86-64 a été vérifiée avant et après le transfert.
Une clé de test jetable a signé les deux paquets et leur manifeste. Les trois
signatures ont été vérifiées. La commande générée fixe les empreintes de
l’installateur et du manifeste. La clé de test expire le 27 décembre 2026
à 12 h 53 min 45 s UTC. Ces fichiers sont réservés à la recette.

Le [contrôle du paquet](../../dev/macro-server/build-package.mjs) de
`0ad50e451` vérifie que chaque binaire embarque l’utilitaire de confinement
d’Argentic pour la bonne architecture. Une première compilation croisée
sans cet utilitaire avait réussi l’installation et l’association avant
d’échouer au test de commande directe. Le contrôle refuse désormais ce
paquet même si sa signature est valide.

#### Vérification du paquet en machine virtuelle

Les neuf scénarios ont réussi sur les deux architectures dans des VM jetables
Ubuntu 24.04.5 LTS sous KVM. Chaque VM utilisait la même architecture que
son hôte. Les libellés des contrôles et leur nombre d’occurrences concordent
pour chaque scénario. Les identifiants de machine et les dates varient selon
la série.

| Scénario | Contrôles réussis par architecture |
| --- | ---: |
| Installation, isolation, redémarrage, coupures, mise à jour et suppression | 215 |
| Sauvegarde et reprise sur une autre machine | 60 |
| Réinstallation sur la même machine associée | 69 |
| Transfert entre deux machines avec le relais de test | 68 |
| Transfert entre deux machines avec Connect local | 68 |
| Service, arrêt, réglages et redémarrage | 113 |
| Rapports et programmation | 75 |
| Interruptions et mise à jour pendant l’activité | 97 |
| Association, perte de liaison et retrait du compte avec Connect local | 90 |
| **Total** | **855** |

Les durées cumulées des bancs s’élèvent à 25 min 29 s sur ARM64 et à
42 min 37 s sur x86-64. Ces durées incluent les démarrages des VM. Elles
dépendent de la machine et du regroupement des scénarios. Elles ne
mesurent pas la vitesse du serveur.

Les essais de mise à jour réutilisent le même programme sous un numéro de
paquet supérieur. Ils vérifient la reprise et la conservation des données.
Une migration entre deux versions différentes du programme demande un autre
essai.

Les [transferts](../../dev/macro-server/system-test/transfer.md) emploient
le banc de `156f1dac6` sur x86-64. Sur ARM64, le banc de `d2cf50528` attend
que la cible enregistre la fin de l’unique exécution si les deux appels au
modèle viennent de se terminer. Une exécution absente ou en double fait
échouer le contrôle immédiatement. Les deux bancs exigent exactement une
exécution terminée.

Sur les deux architectures, après la coupure simulée, seule l’unité de
l’espace dont l’association est incomplète est en échec. Elle refuse le
démarrage avec le code 78 et ne redémarre pas. Cela explique l’état
`degraded` de la VM. Dans celle-ci, `macro-server-host.socket` et
`macro-server-host.service` restent actifs et activés au démarrage.

#### Vérification de la commande d’installation signée

Sur chaque architecture, le compte ordinaire `ubuntu` a exécuté dans une
VM vierge la commande générée à partir du même manifeste signé. Les
**94 contrôles** ont réussi en 3 min 42 s sur ARM64 et en 4 min 59 s sur
x86-64, démarrage de la VM compris.

Les 90 contrôles de Connect local figurent déjà dans le tableau. La commande
en ajoute quatre pour vérifier l’installateur avant `sudo`, le paquet prévu,
les consignes de Macro Connect et la concordance entre l’empreinte affichée
et celle du lien d’association.

Les refus d’un certificat inconnu, d’une redirection vers HTTP et d’une autre
clé ont tous précédé l’installation. Le serveur HTTPS, Connect, le compte
et le fournisseur de test restent dans la VM. L’infrastructure publique
et les [appels IPC de Desktop](desktop-session.md#recette-linux-avec-ipc-natif)
font l’objet d’essais distincts.

#### Première recette avec émulation x86-64

Lors de cette première série, Rust 1.95.0 sur Ubuntu 24.04 ARM64 a produit
le binaire ARM64 et le binaire pour `x86_64-unknown-linux-gnu` avec les
bibliothèques d’Ubuntu 24.04. Ce dernier a été empaqueté avec `--binary`
après intégration de l’utilitaire manquant. Les octets de l’utilitaire de
chaque cible ont été retrouvés dans les deux programmes extraits.

| Fichier de la première recette | Empreinte SHA-256 |
| --- | --- |
| `macro-server_0.1.8_amd64.deb` issu de la compilation croisée | `c1118e73b63cfcfca8200a0618a7f86790d5424cdb86cb171f8dfe2b5a3ade1b` |
| `SHA256SUMS` de la première recette | `9bb739405a4f8b924672ea7a52945011835c3929db182bbdfb4c6c05afbdb409` |

Les 67 tests du paquet ont réussi. Deux ont utilisé le vrai binaire ARM64
sous Bubblewrap pour ouvrir l’espace et démarrer le service de l’hôte.
Sous émulation x86-64 en espace utilisateur, les 62 tests des connexions et
les 39 tests unitaires du moteur ont réussi. Les exécutables extraits des deux
paquets ont donné les mêmes codes de retour et les mêmes messages dans huit
cas de ligne de commande, dont le diagnostic d’une installation incomplète.

Les deux paquets de cette première série ont passé les mêmes 855 contrôles
sous Ubuntu 24.04.5, avec le noyau 6.8.0-155 et systemd 255.4.
La commande signée avec le manifeste de cette série a passé les 94 contrôles
en 3 min 45 s sur ARM64 et en 17 min 36 s sur x86-64 émulé.

Sur ARM64, les neuf scénarios ont pris 27 min 02 s sous KVM. Sur ce même
hôte ARM64, QEMU TCG a émulé des machines x86-64 à trois processeurs
virtuels chacune.

Les adaptations suivantes concernent uniquement le banc sous émulation.

- Le banc synchronise les horloges après ouverture de la session SSH et
  avant de programmer les départs. Pour une [réinstallation](../../dev/macro-server/system-test/restore.md),
  les échéances sont à 90 et 470 secondes. Entre deux machines, elles sont
  à 240 et 500 secondes. L’hôte contrôle les appels au modèle douze secondes
  après chaque échéance. Le banc vérifie à nouveau les compteurs dès que
  les horloges de toutes les VM ont atteint le même instant. Seule la source
  effectue les deux premiers appels, puis seule la cible effectue les deux
  suivants. Le redémarrage n’en ajoute aucun.
- Le scénario d’interruption emploie `DUE_SECONDS=600` pour laisser aux
  mises à jour le temps de finir avant le départ prévu.
- Le noyau d’une VM a signalé une instruction invalide dans Bun au second
  redémarrage de Connect. Le banc de service et les processus de Connect
  dans les VM utilisent donc Bun en mode interprété. L’attente initiale
  du canal de contrôle du banc peut durer 120 secondes. Les vérifications
  portent sur le même paquet et le même code de Connect.

### Vérifications restantes

- Avant de publier, il faut fixer la clé officielle et sa rotation, l’adresse de
  téléchargement, le relais et la durée de conservation à annoncer.
- Distribuer le bloc par un canal de confiance et conserver une adresse distincte
  par version. Une ancienne commande conserve sa distribution d’origine. Lors
  d’une installation administrée sans `--manifest-sha256`, la signature seule
  ne fixe aucune version pour une machine vierge.
- Les mentions de licence doivent être relues avant la première publication.
