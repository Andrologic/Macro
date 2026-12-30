# Renouvellement et suppression d’un compte dans une VM hors ligne

[Le banc](account-lifecycle.sh) installe le paquet signé de test dans une VM KVM
Ubuntu 24.04 jetable, sans carte réseau ni accès SSH. Nginx, le relais et le
service de comptes tournent sous trois comptes Unix. La seule interface réseau
est la boucle locale de la VM. Le banc applique les [fichiers de
préproduction](../../../services/macro-connect/ops/preproduction.md) et
contrôle les routes sur `https://pilot.test` et `https://status.test:8444`
avec deux autorités distinctes. Il vérifie d’abord les unités sans doublure,
puis le rechargement de Nginx et la sonde locale. Une surcharge systemd
temporaire ajoute ensuite le simulateur GitHub dans la seule VM.

## Rejouer

Depuis une copie propre de Macro avec ses dépendances Bun, utiliser un compte
ordinaire ayant accès à KVM. Prévoir deux cœurs, 3,5 Gio de mémoire pour la VM,
un dossier temporaire privé avec 4 Gio disponibles et les outils suivants.

- QEMU de l’architecture native, `qemu-img`, `xorriso`, `qemu-efi-aarch64` sur ARM64
  et les [outils de vérification des paquets](../../../docs/macro-server/distribution.md#préparer-puis-contrôler).
- Bun et Node 24 (24.14 minimum) dans le `PATH`. Préparer une
  [copie compilée du programme de comptes](../../../services/macro-connect/README.md#identité)
  réservée à l’essai. Elle doit inclure son modèle de routage Nginx et le
  raccordement à Connect. Ne jamais utiliser un dossier de production. Les
  sources, `node_modules` et la sortie de compilation sont copiés dans la VM.
- Les binaires natifs de Node, Bun et Nginx doivent fonctionner avec les
  bibliothèques de l’image Ubuntu. Vérifier l’[image officielle et sa liste
  signée](../../../docs/macro-server/installation.md#tests). Relever `image_sha`
  dans cette liste pour la même architecture que l’hôte.
- Préparer une [distribution de recette signée](../../../docs/macro-server/installation.md#préparer-une-distribution)
  avec une clé de test encore valide. Utiliser l’empreinte publique et le SHA-256
  du manifeste attendus par l’opérateur. Garder la clé privée hors de la recette.
  Récupérer au préalable le paquet Ubuntu `bubblewrap` (0.9.0 ou ultérieur)
  de cette architecture depuis un dépôt APT vérifié. Il sert si l’image ne
  l’inclut pas.

Définir `accounts`, `nginx` (chemin de l’exécutable), `bubblewrap` (chemin du
fichier `.deb`), `distribution` (répertoire des huit fichiers signés),
`fingerprint`, `manifest_sha`, `image` et `image_sha`. Exécuter uniquement
le lanceur depuis la racine du dépôt.

```bash
dev/macro-server/system-test/account-lifecycle.sh \
  "$accounts" "$nginx" "$bubblewrap" \
  "$distribution" "$fingerprint" "$manifest_sha" "$image" "$image_sha"
```

Le lanceur vérifie les empreintes, les signatures et le contenu du support
avant l’installation. Il peut s’écouler plusieurs minutes avant le bilan.
Le succès exige la ligne `complete` et un code de sortie nul. En cas d’échec
dans la VM, le numéro de ligne renvoie au [script invité](account-guest.sh).
Les journaux bruts, la base, le lien d’association et les identifiants
restent sur des supports temporaires. Le lanceur vérifie à nouveau l’image
de départ à l’arrêt et supprime le disque différentiel.

## Ce que vérifie le banc

1. Le [client de recette](../../../services/macro-connect/test/account-lifecycle.ts)
   ouvre une session, lit le lien à usage unique et confirme l’association avec
   le client TypeScript de Desktop. Une déconnexion laisse l’espace actif.
2. Après la fermeture du client, sans mandat, attendre que le service ait
   validé les droits à une date postérieure à celle du reçu d’association.
   Cette première attente couvre le [délai de nouvelle tentative de cinq
   minutes](../../../src-tauri/crates/macro-server/src/connect/producer/resident.rs)
   et deux périodes de synchronisation. Avancer ensuite l’horloge de la VM
   de 31 minutes. Vérifier la réponse du service de statut, la nouvelle
   date de validation dans l’espace et la continuité du processus.
3. Couper la source de statut et avancer au-delà de 24 heures. Vérifier
   que la date ne change pas, y compris au redémarrage de l’espace. Rétablir
   la source, franchir le délai de nouvelle tentative et constater le
   renouvellement sans rouvrir Desktop.
4. Arrêter Connect, supprimer le compte du propriétaire et vérifier que
   le service de comptes conserve la transmission en attente. L’espace et
   sa clé doivent encore exister. Rétablir Connect et redémarrer les comptes.
   Vérifier la confirmation, l’accusé de l’instance puis le retrait de l’espace.
5. Avec une conservation d’un jour, vérifier le retrait immédiat de la
   politique et de la clé. Redémarrer le service hôte une minute avant
   l’échéance. Le compte Linux existe encore mais n’a plus accès aux données.
   Après l’échéance, relancer le service et vérifier la disparition du
   répertoire, du compte Linux et de l’identité dans `host.db`. Vérifier
   un démarrage supplémentaire et le maintien du compte témoin.

Ce parcours ne touche pas à l’horloge de l’hôte. Il simule GitHub et le
stockage de Desktop. Il ne mesure pas une journée écoulée en temps réel et
ne remplace ni la [recette avec IPC natif](../../../docs/macro-server/desktop-session.md#essai-avec-le-service-de-comptes-et-nginx)
ni le [pilote sur deux réseaux](../../../docs/macro-server/cahier-des-charges-connect.md#recette-de-mise-à-disposition).

## Résultat ARM64 du 26 décembre 2026

Les quatorze contrôles ont réussi avec le paquet de test et le relais de
Macro `abb53ccb4` associés aux comptes `f0e248c02`. Le banc vérifie aussi les unités
générées, la passerelle HTTPS, son rechargement et la première validation
autonome après association. Lors d’un essai, la première validation a dû
attendre la nouvelle tentative à cinq minutes. Le service est resté actif.

Lors de la campagne précédente, douze contrôles ont réussi sur Ubuntu 24.04.5
avec KVM, le paquet signé de test `156f1dac6`, les comptes `ca85c8d33` et le relais de
`9a828744a`. Après une panne de la source de statut et un saut de 25 heures
sur l’horloge de la VM, les droits ont été renouvelés sans Desktop. La
suppression confirmée a déclenché le retrait, puis la purge a été constatée
à l’expiration du délai d’un jour simulé. Le compte témoin est resté actif.
