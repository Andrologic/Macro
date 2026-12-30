# Préparer une version signée de Macro Server hors ligne

Aucun canal, domaine, relais, délai de conservation ou signataire officiel
n’est désigné ici. Le [contrôle de version](../../dev/macro-server/release.mjs)
travaille sur des fichiers locaux. Il ne signe rien, ne contacte aucun service
et ne déclenche aucune publication, y compris pour Desktop.

## Décisions à consigner avant la signature

Conserver hors du dépôt une fiche de décision authentifiée, avec la date,
le responsable et la version concernée. Faire confirmer séparément les points suivants.

- Le responsable des sources confirme la version **Debian** exacte (avec le
  `~` éventuel), le commit complet et les SHA-256 des deux paquets natifs.
  Archiver les références des constructions, du compilateur et des essais.
  Vérifier depuis un environnement vierge que les sources correspondantes
  sont accessibles, y compris la révision Git d’Argentic inscrite dans
  `src-tauri/Cargo.lock`. Une compilation hors ligne avec un cache déjà
  rempli ne démontre pas qu’un autre poste pourra obtenir cette révision.
  Relire, pour chaque architecture, les [trois mentions de licence](installation.md#mentions-de-licence)
  et consigner le résultat. Les empreintes identifient les textes relus.
- Le responsable du canal de confiance confirme son origine HTTPS et le moyen
  indépendant par lequel les propriétaires l’authentifient. Séparer ses accès
  d’administration de ceux du téléchargement. Deux noms DNS distincts sont
  nécessaires au contrôle mais ne suffisent pas à établir cette indépendance.
- Le responsable de signature communique **hors bande** l’empreinte de la clé
  principale active pour cette version, en 40 caractères hexadécimaux majuscules.
  La comparer intégralement au registre approuvé et vérifier sa période de
  validité et son état de révocation. Ne jamais la déduire du trousseau livré,
  du JSON produit ou de l’identifiant affiché par une signature.
- L’opérateur confirme une origine de téléchargement permettant de réserver
  `/<version Debian>/<nom exact>` en écriture unique, sans alias mobile,
  remplacement ni redirection. Il confirme l’origine du relais configuré
  dans Desktop et la durée annoncée après retrait d’un espace (1 à 65 535 jours).
  L’installation conserve la configuration existante et refuse un conflit.

## Vérifier les sources en ligne

Pour une candidature officielle, utiliser un poste de construction jetable sans
clé de signature. Installer au préalable Git, Bun et la chaîne Rust indiquée
dans `rust-toolchain.toml`, avec le composant `rust-docs` pour les mentions.
Depuis une copie relue des outils de la version, définir `revision` (les
40 caractères du commit Macro approuvé) et `sources` (chemin absolu vers
un nouveau fichier hors du dépôt).

```bash
bun dev/macro-server/sources.mjs "${revision:?}" "${sources:?}"
```

Le [contrôle des sources](../../dev/macro-server/sources.mjs) clone les deux
dépôts GitHub en HTTPS avec un dossier personnel temporaire, sans reprendre la
configuration Git de l’opérateur. Il exige que chaque commit appartienne à
l’historique de `main` et extrait les deux révisions exactes. Les trois
dépendances Argentic doivent désigner le même dépôt et le même commit dans
`src-tauri/Cargo.toml` et `src-tauri/Cargo.lock`. Une intégration par écrasement
des commits peut imposer de modifier ces références et de reconstruire les paquets.
Le service des comptes est déployé séparément. Valider sa compatibilité avec
Connect avant diffusion.

Avec un `CARGO_HOME` vide, `cargo tree` et `cargo metadata` en mode `--locked`
résolvent les dépendances des deux cibles Linux. Le script recalcule les trois
mentions par architecture et inscrit leurs SHA-256, ceux de l’installateur et
du verrou Cargo, les deux commits et la version Debian dans le nouveau fichier.
En cas d’échec, arrêter la préparation. Faire authentifier le SHA-256 affiché
par le responsable des sources et le consigner sous `sources_sha256` dans la
fiche de décision. Transférer le fichier séparément des quatre fichiers à signer
ou à contrôler. Son empreinte doit parvenir au signataire par un canal indépendant.

Ce contrôle établit l’accès aux sources au moment de l’essai. Le poste hors
ligne dépend de la fiabilité du poste de construction et de la fiche approuvée.
Construire ensuite sur chaque architecture native dans une copie propre du
commit vérifié, avec un cache Cargo et un répertoire cible neufs, sans
`--binary`. Conserver les journaux et les empreintes des paquets. Les mentions
seules ne prouvent pas la provenance du binaire.

## Préparer puis contrôler

Sous Linux, prévoir Bun, GnuPG avec `gpgv`, `dpkg-deb` et `readelf`. Utiliser
un espace de travail privé hors du dépôt. Depuis la racine du dépôt, suivre
[la préparation des deux paquets](installation.md#préparer-une-distribution)
jusqu’à la création du dossier **non signé**.
Avant de confier les trois fichiers au signataire, comparer les lignes de
`SHA256SUMS` aux deux empreintes de construction et à celle de l’installateur
relu. Consigner le résultat de `sha256sum "$dir/SHA256SUMS"` dans la fiche de
décision. Figer cette valeur avant signature. Pour reprendre une recette
signée, réutiliser les valeurs de la recette approuvée.

Dans Bash, définir `dir` (dossier de distribution), `record` (nouveau fichier JSON
extérieur), `version`, `revision` et `manifest` (SHA-256 du manifeste seul,
64 caractères hexadécimaux minuscules). Choisir **un seul** des profils suivants.

Pour une répétition, définir `test_fingerprint` depuis la cérémonie de test.
Utiliser exclusivement une clé jetable et des origines réservées aux essais.
Les adresses suivantes sont fictives.

```bash
profile=(--test-fingerprint "${test_fingerprint:?}" --channel https://trust.example
  --downloads https://downloads.example --relay https://relay.example --retention-days 30)
```

Pour une candidature officielle, reprendre les paramètres approuvés et la
fiche des sources. Les origines HTTPS sont en minuscules, sans chemin, barre finale,
paramètres ni port 443 explicite. Le contrôle écarte notamment les IP,
les noms simples et les domaines d’exemple. Il ne peut pas savoir si une
clé déclarée officielle a réellement été mandatée. La sélection hors bande
et la séparation des clés restent indispensables.

```bash
profile=(--official-fingerprint "${official_fingerprint:?}" --channel "${channel:?}"
  --downloads "${downloads:?}" --relay "${relay:?}" --retention-days "${days:?}"
  --sources "${sources:?}" --sources-sha256 "${sources_sha256:?}")
```

Exécuter le bloc commun avec les valeurs de la fiche de décision.

```bash
release=(bun dev/macro-server/release.mjs)
inputs=("${dir:?}" --version "${version:?}" --revision "${revision:?}"
  --manifest-sha256 "${manifest:?}" "${profile[@]}")
```

Avant signature, sur le poste hors ligne, contrôler les quatre fichiers.

```bash
"${release[@]}" before-signing "${inputs[@]}"
```

Comparer les quatre empreintes affichées aux valeurs approuvées. Le profil
officiel exige aussi la concordance avec la fiche des sources, y compris les
six empreintes de licence. Au moindre écart, ne rien signer. Sinon, faire
[signer le manifeste et les deux paquets](installation.md#préparer-une-distribution)
et exporter la seule clé publique prévue. Figer les huit fichiers.

Pour un dossier déjà signé, passer directement au bloc suivant après avoir
défini le profil et les arguments communs.

```bash
inputs+=(--record "${record:?}")
"${release[@]}" prepare "${inputs[@]}" &&
  "${release[@]}" check "${inputs[@]}"
```

`prepare` refuse d’écraser une fiche. `check` la recalcule et la compare octet
par octet. Pour un second contrôle, reconstruire les arguments depuis les
décisions indépendantes et lancer seulement `check`. Tout écart impose l’arrêt.
Ne pas régénérer la fiche pour masquer une différence.

Le JSON contient `test-only` ou `official-candidate`, toujours `published: false`,
le commit déclaré par les deux paquets, les réglages, les huit URL et SHA-256,
les empreintes des trois mentions par architecture et le bloc `command`.
Pour une candidature officielle, `sources` contient aussi le SHA-256 de la
fiche des sources, le commit Argentic et le SHA-256 de `Cargo.lock`.
La signature de `SHA256SUMS` couvre les paquets et l’installateur. Les origines,
le délai et la fiche elle-même dépendent du canal de confiance. Archiver la
fiche et les décisions ensemble. Ne jamais ajouter la fiche aux huit fichiers.

## Rotation et retrait

Tenir un registre des empreintes principales avec versions de début et de fin,
date de retrait et motif. Avant une rotation prévue, faire confirmer la nouvelle
empreinte hors bande et annoncer la transition sur le canal authentifié.
Utiliser la nouvelle clé à partir d’une **nouvelle version**. Exporter une seule
clé principale avec ses sous-clés et vérifier les trois signatures avec la
même empreinte. Conserver les anciennes versions intactes. Une signature
expirée ou révoquée peut empêcher une réinstallation.

En cas de doute sur la clé ou le canal, suspendre la diffusion, avertir par
un moyen indépendant et faire traiter la révocation par le responsable.
Un trousseau figé peut ignorer une révocation ultérieure. Retirer les consignes
concernées, rétablir la confiance hors bande et reprendre avec une nouvelle
version. Ne jamais accepter automatiquement une clé de remplacement.

## Limite de la recette

Rejouer les [essais sur les deux architectures](installation.md#essayer-la-commande-dans-une-machine-vierge).
Une recette réussie reste réservée au test. Pour une candidature, reprendre
la signature autorisée dans un dossier distinct et refaire tous les contrôles.

La mise en ligne exige une décision séparée. Après autorisation, vérifier
l’absence de version préexistante et la protection contre tout remplacement.
Avant toute annonce, récupérer les huit URL exactes sans redirection dans
un dossier neuf et répéter `check` avec ce dossier et la fiche archivée.
Vérifier aussi le relais et le délai réellement exploités. Diffuser ensuite
par le canal indépendant la version, l’empreinte, les réglages et le bloc
`command` intégral décodé du JSON. Au moindre écart, suspendre l’annonce.
Corriger une version déjà diffusée en préparant une version supérieure.
