# Macro · Audit des gains rapides

29 décembre 2026 · Révision `a87b1fcad` · 75 améliorations proposées

> **75 fiches traitées** — Les 44 fiches XS ont été traitées dans les commits
> `2077677c6`, `577825329`, `0fdfd1eb6` et `89a8ef7d1`. Les 27 fiches S et
> les 4 fiches M ont ensuite été corrigées et testées. Les constats, les
> priorités et les numéros de ligne se rapportent à la révision initiale.

| Fiches S et M | Changements | Commit |
| --- | --- | --- |
| 08, 15, 46, 52, 53, 67 | Notifications, panneaux, terminal et ouverture des fenêtres | `159e8bfab` |
| 09, 11, 14, 16, 17, 19 | Catalogues, lancement et reports | `ca593157a` |
| 10, 28, 34, 36, 37, 40, 51, 58, 68 | Archives, modèles, dictée, mises à jour et Pilot | `b930c75f1` |
| 24, 65 | Erreurs de génération et estimation du contexte | `ee7a24568` |
| 30, 70, 73, 74 | Navigation, citations, coloration et brouillons | `1aa511653` |
| 60, 66, 75 | Conversations, fournisseurs et fermeture native | `477afa7a9` |
| 72 | Sélection des tests ciblés | `49baad1db` |

## Priorités de l’audit initial

**Commencer par les rappels, les archives et la dictée (01 à 03).** Les trois
défauts sont reproductibles et chacun se corrige à un endroit précis. Ils
touchent directement l’heure choisie, les résultats déjà obtenus et le moment
où le micro est libéré.

**Deux autres cas méritent une priorité élevée malgré un effort supérieur.**
Une notification peut disparaître sans laisser de trace (08). Au lancement
d’un système, une saisie destinée à une version peut partir avec une autre
(09). Ces deux corrections demandent de tester plusieurs transitions.

## Ordre de travail initial

1. **Corriger les gestes courants (01 à 07).** Chaque correction peut être
   livrée séparément avec un test ciblé. Dans les archives, associer 02 à 21
   pour couvrir la recherche initiale et le chargement de la suite.
2. **Protéger les choix de l’utilisateur (08, 09, 11, 34, 36).** Tester aussi
   les réponses tardives, les erreurs partielles et les nouvelles tentatives.
3. **Réduire les calculs répétés (10, 64, 65).** Comparer le nombre de rendus,
   de lectures et d’estimations avant et après. Mesurer ensuite le temps gagné
   sur de vrais historiques avant de généraliser les optimisations.

## 19 corrections locales proposées pour des problèmes reproduits

| Domaine | Accès direct aux fiches |
| --- | --- |
| Gestes du quotidien | [01 · Rappels](#01--operate--modifier-un-rappel) · [02 · Pagination des archives](#02--archives--garder-la-première-page) · [03 · Libération du micro](#03--dictée--libérer-le-micro-à-larrêt) · [04 · Limite de tours](#04--réglages--respecter-la-limite-de-tours) · [05 · État des mises à jour](#05--mises-à-jour--signaler-un-paquet-inutilisable) · [06 · Recherche du terminal](#06--terminal--retrouver-la-recherche) · [07 · Redimensionnement](#07--panneaux--terminer-un-glissement-interrompu) |
| Architect | [12 · Actualisation du projet](#12--adaptation-en-arrière-plan) · [13 · Numéro de version](#13--numéro-de-version-annoncé) |
| Chat et fichiers | [21 · Recherche en attente](#21--recherche-sans-faux-négatif) · [22 · Erreur de file](#22--erreur-de-file-périmée) · [23 · Contexte dépassé](#23--budget-de-contexte-dépassé) · [25 · Annulation immédiate](#25--interruption-avant-le-démarrage) · [64 · Petits fichiers](#64--petites-pièces-jointes) |
| Modèles et clavier | [32 · Catalogue en cours de chargement](#32--chargement-du-catalogue) · [35 · Suggestion résiduelle](#35--suggestion-réactivée-au-retour) · [42 · Conflit de raccourcis](#42--raccourci-déjà-réattribué) · [43 · Retour après renommage](#43--retour-après-renommage) · [44 · Retour à la cloche](#44--retour-à-la-cloche) |

## Comment lire les constats initiaux

- **Reproduit** · 34 comportements observés dans des scénarios isolés avec
  données synthétiques, dont 19 corrections estimées XS. Les tests emploient
  des composants réels et, selon le cas, des doublures du transport, du matériel
  ou de la couche native.
- **Lecture du code** · 38 points étayés par les chemins d’exécution, parfois
  par un calcul ou un essai isolé de la primitive concernée. Leur effet complet
  dans l’application reste à vérifier.
- **À confirmer** · Les trois hypothèses initiales ont fait l’objet des essais
  et contrôles décrits dans les fiches 73 à 75.
- **Effort estimé** · XS désigne une modification locale avec son test
  (44 points), S une correction impliquant plusieurs états ou composants
  (27 points), M une intervention transversale ou nécessitant des essais
  plus larges (4 points). L’effort ne mesure pas la gravité.

Les dix premières fiches forment la sélection prioritaire. Les suivantes sont
regroupées par domaine. Les liens indiquent les lignes de la révision auditée.

- [Premières corrections](#premières-corrections) · 01 à 10
- [Architect et Operate](#architect-et-operate) · 11 à 20
- [Chat, fichiers et continuité des réponses](#chat-fichiers-et-continuité-des-réponses) · 21 à 31
- [Modèles, voix et réglages](#modèles-voix-et-réglages) · 32 à 41
- [Navigation, clavier et accessibilité](#navigation-clavier-et-accessibilité) · 42 à 51
- [Terminal, intégrations et fiabilité du bureau](#terminal-intégrations-et-fiabilité-du-bureau) · 52 à 63
- [Performances et outillage](#performances-et-outillage) · 64 à 72
- [Pistes examinées après l’audit](#pistes-examinées-après-laudit) · 73 à 75

## Vérifications et limites

L’audit initial a exercé 34 fichiers de tests ciblés. Après les corrections,
la suite Bun a réussi sur 542 fichiers. Les contrôles TypeScript, ESLint,
d’architecture, de traduction dans les six langues et de cohérence des
empreintes Connect ont réussi. La compilation de production respecte les
budgets de taille.

La suite Rust a compté 1 717 tests réussis et 47 ignorés par défaut. Après
la mise à jour des empreintes Connect et le dernier ajustement de la fermeture,
22 tests Rust ciblés ont été rejoués avec succès.

### Vérifications dans Macro Desktop

Les contrôles suivants complètent les tests sur DOM simulé. Ils ont utilisé
des profils isolés, une interface compilée pour la production et un exécutable
Tauri de développement. Les mesures de rendu restent synthétiques.

| Parcours | Résultat observé |
| --- | --- |
| macOS · Chat et réglages | Le panneau droit se rouvre au clavier. Le formulaire de transcription rejette une adresse invalide et un nom composé d’espaces sans perdre les autres champs. L’arbre d’accessibilité expose le message dans le dialogue. |
| macOS · VoiceOver | Dans Macro en plein écran, la validation d’un nom composé d’espaces déclenche une seule lecture de « Indiquez le nom, l’adresse et le modèle du service. » Le résultat est identique avec la touche Entrée et avec un clic sur « Enregistrer ». |
| macOS · Durée de dictée | Après le passage d’un service réglé à 300 s à un service plafonné à 120 s et un redémarrage, revenir au premier service rétablit 300 s. |
| macOS · Audio | Dans WebKit, une piste silencieuse générée en mémoire remplace l’entrée physique. Une seule demande d’arrêt précède le décodage. La sortie WAV est mono, en PCM 16 bits à 16 kHz. |
| macOS · Operate | Après un démarrage direct dans Operate, le dialogue a un fond opaque. Avec un catalogue vide, « Lancer » est désactivé et aucune vérification ne reste affichée. Échap ferme le dialogue. |
| macOS · Mises à jour | Sans serveur de mise à jour configuré, le message d’échec apparaît une seule fois. Il suit le changement de langue du français à l’anglais puis le retour au français. |
| macOS · Fermeture | Le bouton de fermeture, la commande Quitter, le raccourci ⌘Q sur clavier AZERTY et la destruction de la dernière fenêtre donnent tous le code de sortie 0. Le raccourci a déclenché une seule demande de fermeture AppKit. |
| Linux ARM64 · Fermeture | Sous Xvfb et D-Bus, deux passages de chaque scénario ont abouti au code 0, par fermeture normale comme par destruction de la dernière fenêtre. |
| Windows x64 · Fermeture | Dans une session graphique, WebView2 a affiché la fenêtre de Macro avec l’espace de travail configuré. La fermeture normale et la destruction de la dernière fenêtre ont chacune donné le code de sortie 0. |

Pour le cas où la fenêtre disparaît, un test d’intégration temporaire appelle
`destroy()` sur la fenêtre Tauri visible. Le journal confirme sa destruction
avant la demande de sortie. Sur les trois systèmes, chaque service contrôlé
(MCP, Connect, opérations sur les secrets et surveillance des fichiers)
démarre et termine son nettoyage une seule fois par sortie. Sous Linux,
le premier passage a signalé un avertissement FUSE du portail de fichiers.
Le second passage, avec un répertoire d’exécution privé, a réussi sans cet
avertissement.

Sous Windows, le premier essai en session SSH sans affichage a échoué à la
création de la fenêtre WebView2. Les deux scénarios ont été rejoués dans la
session graphique avec un profil temporaire valide. Le test utilise un binaire
x64 compilé avec LLVM-MinGW. La chaîne MSVC et l’installateur de distribution
restent hors du périmètre de cet essai.

Les vérifications natives ont révélé trois défauts. Les commits `9b0308040`
et `7ce8a907b` corrigent le faux message de vérification, le doublon de traduction
et les styles manquants du dialogue. Les trois parcours ont été rejoués sur
macOS. Les 542 fichiers de tests Bun ont de nouveau réussi, de même que les
contrôles TypeScript, ESLint et de taille des fichiers compilés.

**Limites** — Le test vocal a porté sur l’erreur de saisie du nom. Les échecs
d’enregistrement et de suppression restent couverts par les tests automatisés.
VoiceOver a été désactivé après les essais. La capture au microphone et la
transcription de la voix restent à vérifier.
Le contrôle des mises à jour couvre l’affichage de l’échec, sans
téléchargement ni installation.

## Premières corrections

### 01 · Operate · Modifier un rappel

**XS · Reproduit** · [OperateAttentionRows.tsx L118](../src/components/operate/OperateAttentionRows.tsx#L118) · [OperateSnooze.tsx L80](../src/components/operate/OperateSnooze.tsx#L80)

Pour un rappel prévu dans deux heures, « Personnaliser » propose le lendemain à 9 h. Valider sans retoucher les champs peut repousser la demande.

**Correction et contrôle** — Passer `snoozedUntil ?? undefined` à `initialUntil`. Vérifier que l’édition reprend la date et l’heure enregistrées et que la création conserve la valeur par défaut.

### 02 · Archives · Garder la première page

**XS · Reproduit** · [ConversationArchive.tsx L604](../src/components/chat/ConversationArchive.tsx#L604) · [ConversationArchive.tsx L1153](../src/components/chat/ConversationArchive.tsx#L1153)

Quand la première page affiche deux résultats, un échec de « Charger plus » efface ces résultats de l’écran et fait disparaître le bouton de reprise.

**Correction et contrôle** — En cas d’ajout, garder les résultats et le curseur. Faire échouer la deuxième page puis réessayer au même décalage, sans doublon.

### 03 · Dictée · Libérer le micro à l’arrêt

**XS · Reproduit** · [microphoneRecorder.ts L152](../src/services/speech/microphoneRecorder.ts#L152)

La piste simulée reste active pendant le décodage WAV. Elle ne s’arrête qu’à la fin de la conversion.

**Correction et contrôle** — Arrêter les pistes dès l’événement `stop` et rendre ce nettoyage idempotent. Suspendre le décodeur et vérifier un seul arrêt, y compris si la conversion échoue.

### 04 · Réglages · Respecter la limite de tours

**XS · Reproduit** · [GeneralView.tsx L59](../src/components/settings/views/GeneralView.tsx#L59) · [GeneralView.tsx L83](../src/components/settings/views/GeneralView.tsx#L83)

Donner puis retirer le focus au champ pendant une lecture lente peut faire apparaître une limite de 50 tours alors que la limite enregistrée est désactivée. Aucune saisie n’est nécessaire.

**Correction et contrôle** — Désactiver le champ et l’interrupteur jusqu’à la lecture. Avec une réponse `null`, vérifier que la limite reste désactivée et qu’aucune préférence n’est écrite.

### 05 · Mises à jour · Signaler un paquet inutilisable

**XS · Reproduit** · [useAppUpdateStore.ts L247](../src/stores/useAppUpdateStore.ts#L247) · [app_updates.rs L1022](../src-tauri/src/app_updates.rs#L1022)

Si le paquet retourné contient une erreur d’activation, l’état de l’interface indique `error` mais la vérification renvoie `ready` à son appelant.

**Correction et contrôle** — Dériver les deux valeurs de la même condition. Couvrir un paquet sain, un paquet en erreur et une réponse vide.

### 06 · Terminal · Retrouver la recherche

**XS · Reproduit** · [TerminalPanel.tsx L67](../src/components/terminal/TerminalPanel.tsx#L67) · [TerminalPanel.tsx L101](../src/components/terminal/TerminalPanel.tsx#L101)

Après une première recherche et un clic dans le terminal, un second Ctrl/Cmd+F est intercepté mais le curseur reste dans le terminal.

**Correction et contrôle** — Si la recherche est déjà ouverte, rendre le focus au champ et sélectionner son contenu. Partager cette action avec la loupe. Vérifier les deux déclencheurs.

### 07 · Panneaux · Terminer un glissement interrompu

**XS · Reproduit** · [PanelResizer.tsx L104](../src/components/layout/PanelResizer.tsx#L104)

Si la fenêtre perd le focus pendant le glissement, un simple mouvement au retour continue de redimensionner le panneau et la sélection de texte reste bloquée.

**Correction et contrôle** — Réutiliser la fin de glissement sur `window.blur`. Contrôler le curseur, la sélection et l’absence de déplacement après retour dans la fenêtre.

### 08 · Notifications · Préserver les envois au bureau

**S · Reproduit** · [toastService.tsx L176](../src/components/ui/toastService.tsx#L176) · [toastService.tsx L575](../src/components/ui/toastService.tsx#L575)

Dans le test, ouvrir le centre de notifications pendant un envoi « Bureau uniquement » a annulé l’envoi. Quand le canal est devenu indisponible, il ne restait ni notification à l’écran ni entrée dans l’historique.

**Corrigé** — Ouvrir le centre masque les notifications visibles et laisse les envois au bureau se terminer. En cas d’échec, le message reste consultable. Une annulation explicite interrompt toujours l’envoi. [Tests](../src/components/ui/Toaster.test.ts)

### 09 · Lancement · Séparer les entrées par version

**S · Reproduit** · [ArchitectLaunchDialog.tsx L118](../src/components/operate/ArchitectLaunchDialog.tsx#L118) · [ArchitectLaunchDialog.tsx L263](../src/components/operate/ArchitectLaunchDialog.tsx#L263) · [ArchitectLaunchDialog.tsx L410](../src/components/operate/ArchitectLaunchDialog.tsx#L410)

Un texte saisi pour la V1 reste dans le champ de la V2. Dans le parcours texte libre ou JSON, il peut partir avec la nouvelle version. Les champs structurés sont déjà réinitialisés.

**Corrigé** — Chaque version de chaque blueprint garde son propre brouillon de texte ou de JSON, y compris après un échec. La découverte d’une version plus récente lors d’un nouvel essai ne change plus la version choisie. [Tests](../src/components/operate/ArchitectLaunchDialog.test.tsx)

### 10 · Historique · Éviter les rendus sans changement

**S · Reproduit** · [ConversationArchive.tsx L204](../src/components/chat/ConversationArchive.tsx#L204)

Dix modifications du seul brouillon ont provoqué dix nouveaux rendus d’une ligne de conversation isolée. La ligne s’abonne à tout l’état du chat pour lire cinq fonctions.

**Corrigé** — La ligne ne s’abonne qu’aux cinq actions utilisées. React Profiler ne relève plus aucun rendu supplémentaire de la ligne isolée pour dix modifications du brouillon. [Tests](../src/components/chat/ConversationArchive.test.tsx)

## Architect et Operate

### 11 · Chargements concurrents

**S · Reproduit** · [useArchitectLibraryStore.ts L82](../src/stores/useArchitectLibraryStore.ts#L82) · [useArchitectLibraryStore.ts L141](../src/stores/useArchitectLibraryStore.ts#L141) · [ArchitectLibraryNavigator.tsx L254](../src/components/architect/ArchitectLibraryNavigator.tsx#L254)

Avec deux sélections rapides, B termine sa lecture, puis A répond. Le cache de A reste en état `loading` malgré sa réponse. L’arbre utilise ce cache.

**Corrigé** — Chaque projet actualise son propre cache. Le résultat tardif de A ne remplace ni la sélection de B ni une lecture plus récente de A. [Tests](../src/stores/useArchitectLibraryStore.projects.test.ts)

### 12 · Adaptation en arrière-plan

**XS · Reproduit** · [useArchitectLibraryStore.ts L112](../src/stores/useArchitectLibraryStore.ts#L112) · [useArchitectLibraryStore.ts L266](../src/stores/useArchitectLibraryStore.ts#L266)

Si la sélection passe à B avant la fin d’une adaptation vers A, Macro ne recharge pas A. Le brouillon créé peut manquer dans l’arbre jusqu’à la prochaine actualisation.

**Correction et contrôle** — Appeler `refreshProjectBlueprints` pour la destination même si la sélection a changé. Vérifier que B reste actif et que la copie figure dans A.

### 13 · Numéro de version annoncé

**XS · Reproduit** · [SaveVersionDialog.tsx L74](../src/components/architect/SaveVersionDialog.tsx#L74) · [storage_index.rs L238](../src-tauri/src/db/architect_library/storage_index.rs#L238) · [architect_library.rs L826](../src-tauri/src/db/architect_library.rs#L826)

Après suppression de la V2, si seule la V1 reste, la fenêtre propose la V2. Le compteur natif continue à 3. En erreur de lecture, la fenêtre annonce même une V1.

**Correction et contrôle** — Employer « Enregistrer une version » avant confirmation et afficher le numéro retourné après succès. Tester V1 restante, V2 supprimée, V3 créée, puis la lecture en erreur.

### 14 · Catalogue partiellement indisponible

**M · Reproduit** · [ArchitectLaunchDialog.tsx L38](../src/components/operate/ArchitectLaunchDialog.tsx#L38) · [ArchitectLaunchDialog.tsx L360](../src/components/operate/ArchitectLaunchDialog.tsx#L360)

Si la lecture des versions du système A échoue, le lanceur écarte aussi le système B dont les versions ont été chargées.

**Corrigé** — Le catalogue conserve les systèmes accessibles et propose de recharger les données manquantes. Un échec total et un catalogue vide ont des messages distincts, sans indication de vérification en cours. Le dialogue charge ses styles dès son ouverture dans Operate. [Tests](../src/components/operate/ArchitectLaunchDialog.test.tsx)

### 15 · Place laissée à la conversation

**S · Reproduit** · [App.tsx L237](../src/App.tsx#L237) · [App.tsx L593](../src/App.tsx#L593) · [PanelResizer.tsx L15](../src/components/layout/PanelResizer.tsx#L15)

À 700 px de largeur, Operate accepte un panneau droit de 600 px. En comptant le séparateur de 6 px, le centre ne dispose plus que de 94 px avant les autres marges.

**Corrigé** — Dans une fenêtre de 700 px, le panneau du graphe est limité à 350 px. Il reprend les 600 px enregistrés quand la fenêtre atteint 1 500 px. [Tests](../src/App.test.tsx)

### 16 · Heure locale inexistante

**S · Reproduit** · [operateColumnModel.ts L132](../src/components/operate/operateColumnModel.ts#L132) · [OperateSnooze.tsx L93](../src/components/operate/OperateSnooze.tsx#L93)

Dans le fuseau Europe/Paris, le 28 mars 2027, 2 h 30 et 3 h 30 donnent le même instant. Une saisie peut ainsi être décalée sans avertissement.

**Corrigé** — Le dialogue refuse 2 h 30 le 28 mars 2027 à Paris et signale l’heure inexistante. Le même horaire la veille et 3 h 30 le jour du changement restent valides. [Tests](../src/components/operate/operateColumnModel.test.ts)

### 17 · Avertissement de report

**S · Reproduit** · [OperateSnooze.tsx L28](../src/components/operate/OperateSnooze.tsx#L28) · [OperateSnooze.tsx L45](../src/components/operate/OperateSnooze.tsx#L45)

Pour une échéance dans 61 minutes, ouvrir le menu, attendre deux minutes puis reporter d’une heure dépasse la limite. Le pictogramme utilise l’heure d’ouverture, le report utilise l’heure du clic.

**Corrigé** — Le pictogramme apparaît quand un report d’une heure atteint l’échéance. Si le minuteur tarde, le clic affiche l’avertissement et applique le report demandé. [Tests](../src/components/operate/OperateColumn.test.tsx)

### 18 · Recherche dans les diagnostics

**XS · Lecture du code** · [Diagnostics030.tsx L16](../src/components/agsdl/Diagnostics030.tsx#L16) · [Diagnostics030.tsx L30](../src/components/agsdl/Diagnostics030.tsx#L30)

L’explication traduite est affichée mais absente du filtre. Une recherche sur les mots lus à l’écran peut donc ne rien trouver.

**Correction et contrôle** — Inclure l’explication localisée dans le filtre et réutiliser le texte pour le rendu. Tester une expression présente uniquement dans la traduction.

### 19 · Distinguer les systèmes homonymes

**S · Reproduit** · [ArchitectLaunchDialog.tsx L38](../src/components/operate/ArchitectLaunchDialog.tsx#L38) · [ArchitectLaunchDialog.tsx L331](../src/components/operate/ArchitectLaunchDialog.tsx#L331) · [GroupCombobox.tsx L275](../src/components/ui/GroupCombobox.tsx#L275)

Le lanceur regroupe les systèmes de tous les projets sous leur seul nom. Deux projets avec un système « Revue » produisent des choix visuellement identiques.

**Corrigé** — Pour des systèmes homonymes, le sélecteur précise le projet. Si les noms de projets coïncident aussi, il ajoute l’identifiant du système. Les deux choix lancent leur propre version. [Tests](../src/components/operate/ArchitectLaunchDialog.test.tsx)

### 20 · Terminer le premier exercice

**XS · Lecture du code** · [README.md L3](../docs/user-guide/README.md#L3) · [getting-started.md L48](../docs/user-guide/getting-started.md#L48) · [ArchitectBlueprintPanel.tsx L139](../src/components/architect/ArchitectBlueprintPanel.tsx#L139) · [ArchitectLaunchDialog.tsx L276](../src/components/operate/ArchitectLaunchDialog.tsx#L276)

Le sommaire promet de suivre une exécution. Le guide s’arrête après l’enregistrement et le partage, sans essayer la note de réunion.

**Correction et contrôle** — Ajouter une étape de lancement depuis la version enregistrée, une note fictive et le résultat attendu dans Operate. Contrôler que le lecteur retrouve au plus trois actions.

## Chat, fichiers et continuité des réponses

### 21 · Recherche sans faux négatif

**XS · Reproduit** · [ConversationArchive.tsx L624](../src/components/chat/ConversationArchive.tsx#L624) · [ConversationArchive.tsx L1150](../src/components/chat/ConversationArchive.tsx#L1150)

Dès le deuxième caractère, si aucun titre ne correspond, « Aucun résultat » s’affiche pendant les 180 ms qui précèdent la requête. Deux résultats sont ensuite apparus dans le test.

**Correction et contrôle** — Passer en attente dès la programmation de la recherche. Tester une réponse vide, une réponse non vide et le retour à un seul caractère.

### 22 · Erreur de file périmée

**XS · Reproduit** · [QueuedMessagesPanel.tsx L16](../src/components/chat/QueuedMessagesPanel.tsx#L16) · [QueuedMessagesPanel.tsx L53](../src/components/chat/QueuedMessagesPanel.tsx#L53)

Après l’échec du retrait d’un message, l’erreur reste sous le message suivant quand le premier disparaît.

**Correction et contrôle** — Associer l’erreur à l’identifiant concerné et la retirer dès sa sortie de file. Tester avec deux messages puis une file vide.

### 23 · Budget de contexte dépassé

**XS · Reproduit** · [ContextWindowIndicator.tsx L108](../src/components/chat/ContextWindowIndicator.tsx#L108) · [ContextWindowIndicator.tsx L548](../src/components/chat/ContextWindowIndicator.tsx#L548)

Un diagnostic à 125 % est présenté comme 100 % dans l’infobulle. On ne voit pas quelle quantité de contexte retirer.

**Correction et contrôle** — Conserver le ratio réel pour les textes. Plafonner uniquement les jauges. Vérifier 82 %, 100 % et 125 %, y compris dans le détail.

### 24 · Deux erreurs dans le même tour

**S · Reproduit** · [toolCallingLoop.ts L218](../src/services/ai/toolCallingLoop.ts#L218)

Dans la boucle d’outils, un échec du fournisseur suivi d’un échec d’enregistrement remonte seulement la seconde erreur. La cause utile au diagnostic disparaît.

**Corrigé** — Une erreur composée conserve les deux causes. Les diagnostics d’arrêt et la consigne de ne pas réessayer après un refus d’admission sont conservés. [Tests](../src/services/ai/toolCallingLoop.test.ts)

### 25 · Interruption avant le démarrage

**XS · Reproduit** · [chatStreamOrchestrator.ts L206](../src/services/chatStreamOrchestrator.ts#L206)

Passé directement à l’orchestrateur, un signal déjà annulé déclenche un appel au transport et aucun rappel d’annulation. Le parcours principal possède aussi des contrôles en amont.

**Correction et contrôle** — Vérifier `signal.aborted` à l’entrée. Tester zéro appel au transport, un seul `onAbort` et le nettoyage du tampon.

### 26 · Import d’image interrompu

**XS · Lecture du code** · [ChatZone.tsx L2106](../src/components/chat/ChatZone.tsx#L2106) · [ChatZone.tsx L2278](../src/components/chat/ChatZone.tsx#L2278)

Changer de conversation pendant le décodage produit un conseil sur les formats et les tailles. Le cas est déjà correctement expliqué si le changement a lieu avant la lecture.

**Correction et contrôle** — Réutiliser `chat.imageImportContextChanged` pour les deux moments. Retarder la lecture d’une image valide et vérifier qu’aucun fil ne la reçoit.

### 27 · Second dépôt de fichiers

**XS · Lecture du code** · [ChatZone.tsx L2265](../src/components/chat/ChatZone.tsx#L2265) · [ChatZone.tsx L2288](../src/components/chat/ChatZone.tsx#L2288)

Pendant un import, la zone intercepte un second dépôt puis l’ignore. L’utilisateur ne sait pas que les nouveaux fichiers manquent.

**Correction et contrôle** — Afficher le message existant qui signale qu’un import est en cours. Tester deux dépôts rapprochés et vérifier que seul le premier démarre.

### 28 · Renommage refusé

**S · Lecture du code** · [ConversationArchive.tsx L218](../src/components/chat/ConversationArchive.tsx#L218) · [ConversationArchive.tsx L438](../src/components/chat/ConversationArchive.tsx#L438) · [useChatStore.ts L8348](../src/stores/useChatStore.ts#L8348)

Si l’enregistrement du titre échoue, la fenêtre de renommage ne traite pas le rejet de la promesse et ne signale pas l’erreur.

**Corrigé** — Un seul renommage part à la fois. Après un refus, le dialogue garde le texte saisi et affiche une erreur traduite. Un nouvel essai réussi ferme le dialogue. [Tests](../src/components/chat/ConversationArchive.test.tsx)

### 29 · Nettoyage après suppression

**XS · Lecture du code** · [ConversationArchive.tsx L930](../src/components/chat/ConversationArchive.tsx#L930)

Après suppression réussie, une erreur de nettoyage de l’archive est écrite directement en français. La ligne supprimée peut aussi avoir quitté l’écran avant la réponse.

**Correction et contrôle** — Signaler séparément ce succès partiel via une traduction et une notification persistante. Vérifier le message après disparition de la ligne, en français et en anglais.

### 30 · Défilement entre deux fils

**S · Lecture du code** · [ChatZone.tsx L2000](../src/components/chat/ChatZone.tsx#L2000)

Les deux rappels d’animation du saut en bas d’un fil restent programmés quand le fil change. Le premier peut déplacer le suivant ou effacer sa demande de défilement.

**Corrigé** — Le changement de fil annule le rappel en attente. Chaque étape du défilement vérifie encore le fil courant et laisse la priorité au résultat de recherche demandé. [Tests](../src/components/chat/ChatZone.test.tsx)

### 31 · Singulier dans les archives

**XS · Lecture du code** · [ConversationArchive.tsx L1112](../src/components/chat/ConversationArchive.tsx#L1112) · [fr.json L477](../src/i18n/locales/fr.json#L477) · [en.json L477](../src/i18n/locales/en.json#L477)

Le compteur accessible emploie le pluriel pour une seule correspondance en français et en anglais.

**Correction et contrôle** — Ajouter les formes de pluriel adaptées aux langues concernées. Vérifier les noms accessibles pour un et deux messages.

## Modèles, voix et réglages

### 32 · Chargement du catalogue

**XS · Reproduit** · [ModelDropdown.tsx L166](../src/components/ai/ModelDropdown.tsx#L166) · [ModelDropdown.tsx L193](../src/components/ai/ModelDropdown.tsx#L193)

Avec un catalogue initialement vide et une lecture en cours, le sélecteur annonce déjà qu’aucun modèle n’est activé.

**Correction et contrôle** — Montrer l’attente dans ce cas. Réserver le message vide à une réponse terminée et garder les choix en cache utilisables pendant l’actualisation.

### 33 · Accès direct aux connexions IA

**XS · Lecture du code** · [ModelDropdown.tsx L193](../src/components/ai/ModelDropdown.tsx#L193)

En l’absence de fournisseur utilisable ou de modèle activé, le sélecteur laisse l’utilisateur chercher les réglages.

**Correction et contrôle** — Proposer « Ouvrir Connexions IA » en dehors de la liste d’options, uniquement hors recherche et après chargement. Vérifier la destination et le parcours clavier.

### 34 · Modification groupée des modèles

**S · Reproduit** · [ModelsSettings.tsx L290](../src/components/settings/views/ai/ModelsSettings.tsx#L290) · [useProviderStore.ts L1935](../src/stores/useProviderStore.ts#L1935)

Avec un filtre et trois modèles concernés, un échec sur le deuxième interrompt la boucle. Le premier a déjà été traité et le troisième ne l’est jamais.

**Corrigé** — L’opération continue après un échec et affiche le bilan cumulé. La reprise ne concerne que les modèles en échec qui correspondent encore au filtre et restent à modifier. [Tests](../src/components/settings/views/ai/ModelsSettings.test.tsx)

### 35 · Suggestion réactivée au retour

**XS · Reproduit** · [ModelsSettings.tsx L1127](../src/components/settings/views/ai/ModelsSettings.tsx#L1127) · [ModelsSettings.tsx L1148](../src/components/settings/views/ai/ModelsSettings.tsx#L1148)

Choisir une suggestion avec la flèche, quitter le champ, y revenir et presser Entrée remplace le texte par l’ancienne suggestion.

**Correction et contrôle** — Réinitialiser l’index au départ du champ. Vérifier le retour par Tab, la sélection volontaire au clavier et le clic à la souris.

### 36 · Canal de mise à jour incohérent

**S · Reproduit** · [UpdateChannelSettings.tsx L87](../src/components/settings/views/UpdateChannelSettings.tsx#L87) · [UpdateChannelSettings.tsx L201](../src/components/settings/views/UpdateChannelSettings.tsx#L201)

Une initialisation lente peut réafficher Stable après l’enregistrement d’Aperçu. Le test obtient une préférence enregistrée différente du choix visible.

**Corrigé** — Le canal enregistré est lu indépendamment du démarrage du service. Dans les deux ordres de résolution, un choix plus récent garde la priorité. [Tests](../src/components/settings/views/UpdateChannelSettings.test.tsx)

### 37 · Durée de dictée mémorisée

**S · Reproduit** · [useSpeechToTextStore.ts L125](../src/stores/useSpeechToTextStore.ts#L125) · [providerSelection.ts L7](../src/services/speech/providerSelection.ts#L7)

Après être passé d’un service réglé à 300 s à un autre plafonné à 120 s, on retrouve le premier réglé à 120 s.

**Corrigé** — La durée effective tient compte du plafond de chaque service. Le retour à 300 s après un passage à 120 s a été vérifié en test automatisé et après un redémarrage de Macro sur macOS. [Tests](../src/services/preferences.test.ts)

### 38 · Étape réelle de la dictée

**XS · Lecture du code** · [SpeechDictationButton.tsx L29](../src/components/chat/SpeechDictationButton.tsx#L29) · [ChatZone.tsx L3439](../src/components/chat/ChatZone.tsx#L3439) · [fr.json L86](../src/i18n/locales/fr.json#L86)

Le même libellé « Audio envoyé » sert pendant la demande d’accès au micro, la transcription et la correction du texte.

**Correction et contrôle** — Séparer les trois libellés accessibles. Contrôler que la demande d’autorisation ne laisse pas croire qu’un envoi a déjà eu lieu.

### 39 · Dossier de lancement illisible

**XS · Lecture du code** · [LaunchFolderSettings.tsx L15](../src/components/settings/views/LaunchFolderSettings.tsx#L15) · [useLaunchFolder.ts L11](../src/components/settings/views/useLaunchFolder.ts#L11)

En cas d’erreur de lecture, les actions affichées invitent à remplacer le dossier ou à rétablir celui par défaut.

**Correction et contrôle** — Ajouter « Réessayer » pour relire sans écrire. Simuler une indisponibilité temporaire puis retrouver le chemin personnalisé.

### 40 · Nouvel essai de téléchargement

**S · Lecture du code** · [UpdateModal.tsx L58](../src/components/updates/UpdateModal.tsx#L58) · [UpdateChannelSettings.tsx L150](../src/components/settings/views/UpdateChannelSettings.tsx#L150) · [useAppUpdateStore.ts L89](../src/stores/useAppUpdateStore.ts#L89)

Si le nettoyage du paquet échoue, la fenêtre se ferme et les contrôles suivants sont bloqués. Les deux boutons de téléchargement ne traitent pas le rejet de `reset()`.

**Corrigé** — Une erreur de nettoyage reste visible. La fenêtre de mise à jour et les réglages permettent de relancer le nettoyage avant tout nouveau téléchargement, y compris après deux échecs. [Tests](../src/stores/useAppUpdateStore.test.ts)

### 41 · Notes de version

**XS · Lecture du code** · [ReleaseNotesModal.tsx L54](../src/components/modals/ReleaseNotesModal.tsx#L54)

À la fermeture, sauvegarder la version lue et effacer les notes en attente sont deux écritures indépendantes. La seconde peut réussir malgré l’échec de la première.

**Correction et contrôle** — Attendre la confirmation de lecture avant de nettoyer, puis traiter les rejets. Simuler le premier échec et rouvrir les notes téléchargées.

## Navigation, clavier et accessibilité

### 42 · Raccourci déjà réattribué

**XS · Reproduit** · [ShortcutsView.tsx L296](../src/components/settings/views/ShortcutsView.tsx#L296) · [useShortcutsStore.ts L126](../src/stores/useShortcutsStore.ts#L126)

Désactiver Mod+1 pour Architect, l’attribuer à Operate puis réinitialiser Architect laisse les affectations intactes sans expliquer le refus.

**Correction et contrôle** — Réutiliser l’alerte de conflit de l’enregistrement. Vérifier qu’Operate est nommé et qu’aucun raccourci existant n’est écrasé.

### 43 · Retour après renommage

**XS · Reproduit** · [ConversationArchive.tsx L427](../src/components/chat/ConversationArchive.tsx#L427) · [ConfirmPromptModal.tsx L90](../src/components/ui/ConfirmPromptModal.tsx#L90) · [Dialog.tsx L224](../src/components/ui/Dialog.tsx#L224)

Ouvrir « Renommer » depuis le menu d’une conversation puis presser Échap laisse le focus sur le corps de la page dans le DOM de test.

**Correction et contrôle** — Donner `menuTriggerRef` comme cible de retour au dialogue. Vérifier le retour au bouton d’actions après annulation ou succès, y compris si un autre dialogue s’ouvre.

### 44 · Retour à la cloche

**XS · Reproduit** · [NotificationCenterPopover.tsx L96](../src/components/layout/NotificationCenterPopover.tsx#L96) · [HeaderStatus.tsx L70](../src/components/layout/HeaderStatus.tsx#L70)

Depuis un bouton du centre de notifications, Échap ferme le panneau sans rendre le focus à la cloche.

**Correction et contrôle** — Revenir à l’ancre si le focus était dans le panneau. Vérifier qu’un clic à l’extérieur conserve sa propre cible.

### 45 · Sélecteur de mode compact

**XS · Lecture du code** · [Header.tsx L114](../src/components/layout/Header.tsx#L114) · [Header.tsx L298](../src/components/layout/Header.tsx#L298)

Le menu compact surveille les clics extérieurs. Le bouton n’annonce pas l’ouverture et le menu ne traite pas Échap.

**Correction et contrôle** — Exposer `aria-expanded`, écouter Échap depuis le bouton et le menu déporté, puis rendre le focus au bouton. Vérifier sans changer de mode.

### 46 · Panneau droit au clavier

**S · Lecture du code** · [App.tsx L366](../src/App.tsx#L366) · [runtime.ts L190](../src/shortcuts/runtime.ts#L190)

Dans Chat, à 900 px avec le panneau gauche ouvert, le bouton d’ouverture du panneau droit replie le panneau gauche. Le raccourci `Mod+]` laisse les deux panneaux ouverts.

**Corrigé** — Le bouton et le raccourci de Chat utilisent le même gestionnaire. À 900 px, le panneau gauche se replie puis revient après agrandissement. Operate conserve sa commande spécifique. [Tests](../src/App.test.tsx)

### 47 · Contraste du mode actif

**XS · Lecture du code** · [Header.tsx L328](../src/components/layout/Header.tsx#L328) · [solarized-light.json L7](../public/themes/solarized-light.json#L7)

Dans le menu compact de Solarized Light, le contraste calculé du libellé actif sur le fond teinté vaut environ 3,05 pour 1.

**Correction et contrôle** — Utiliser la couleur de texte de la carte en gardant la teinte. Le calcul passe à 5,68 pour 1. Contrôler les thèmes intégrés et les états de survol.

### 48 · Chargement accessible

**XS · Lecture du code** · [App.tsx L86](../src/App.tsx#L86)

L’écran de démarrage critique ne contient que deux formes animées. L’attente n’a aucun libellé accessible.

**Correction et contrôle** — Ajouter un statut traduit « Démarrage de Macro… ». Vérifier qu’il disparaît une fois la fenêtre disponible ou en cas d’erreur.

### 49 · Séparateurs en français

**XS · Lecture du code** · [App.tsx L582](../src/App.tsx#L582) · [App.tsx L598](../src/App.tsx#L598)

Les deux poignées de redimensionnement de la fenêtre principale sont nommées en anglais quelle que soit la langue active.

**Correction et contrôle** — Traduire les libellés accessibles via i18n. Vérifier le nom de chaque séparateur au clavier en français et en anglais.

### 50 · Flèches dans les onglets

**XS · Lecture du code** · [Tabs.tsx L111](../src/components/ui/Tabs.tsx#L111)

Haut et Bas activent un autre onglet même dans une barre horizontale. Ces événements sont alors consommés au lieu de rester disponibles pour le défilement.

**Correction et contrôle** — Respecter l’orientation du groupe. Tester Gauche et Droite en horizontal, Haut et Bas en vertical, ainsi que Début et Fin.

### 51 · Erreur de saisie dans une fenêtre modale

**S · Lecture du code** · [SpeechProviderEditor.tsx L67](../src/components/settings/views/ai/SpeechProviderEditor.tsx#L67) · [Dialog.tsx L124](../src/components/ui/Dialog.tsx#L124) · [App.tsx L645](../src/App.tsx#L645)

Le formulaire de transcription envoie les erreurs de sauvegarde au système de notifications placé à la racine. Le dialogue rend le contenu extérieur inerte et le masque aux technologies d’assistance.

**Corrigé** — Les erreurs de validation, d’enregistrement ou de suppression produisent une seule alerte dans le dialogue actif. Sur macOS, VoiceOver a lu une seule fois l’erreur de nom manquant lors de chaque essai, au clavier et au clic. [Tests](../src/components/settings/views/ai/SpeechSettings.test.tsx)

## Terminal, intégrations et fiabilité du bureau

### 52 · Recherche sur les lignes longues

**M · Reproduit** · [terminalSearch.ts L78](../src/services/terminalSearch.ts#L78)

Avec un terminal de dix colonnes, `12345678abcdef` est coupé après `ab`. Rechercher `abcd` ne donne rien, alors que `cdef` est trouvé.

**Corrigé** — La recherche joint uniquement les lignes de continuation marquées `isWrapped`. Les [tests de régression](../src/services/terminalSearch.test.ts) vérifient que la sélection conserve les coordonnées des cellules sur plusieurs lignes, y compris avec des caractères larges, et que la recherche ne franchit pas un vrai saut de ligne.

### 53 · Dimensions après reconnexion

**S · Lecture du code** · [terminalRuntime.ts L309](../src/services/terminalRuntime.ts#L309) · [terminalRuntime.ts L375](../src/services/terminalRuntime.ts#L375) · [TerminalPanel.tsx L225](../src/components/terminal/TerminalPanel.tsx#L225)

Le terminal mémorise une taille même lorsque le panneau n’a pas encore de session active pour la transmettre. La même taille peut ensuite être ignorée au moment de la reconnexion.

**Corrigé** — Le terminal transmet ses dimensions uniquement lorsque la session est active. À chaque reconnexion, il oublie la taille précédente et recalcule les dimensions. Le [test de régression](../src/services/terminalRuntime.test.ts) vérifie un seul envoi à taille constante, à la première connexion après montage puis à la reconnexion.

### 54 · Recherche des outils MCP

**XS · Lecture du code** · [MCPServersPanel.tsx L66](../src/components/settings/mcp/MCPServersPanel.tsx#L66) · [MCPServersPanel.tsx L207](../src/components/settings/mcp/MCPServersPanel.tsx#L207)

Le catalogue d’un serveur cherche dans les descriptions des outils. La recherche qui filtre les serveurs ne consulte que les noms des outils.

**Correction et contrôle** — Partager le critère nom et description. Vérifier qu’un terme propre à une description retrouve le bon serveur et le bon outil.

### 55 · Conserver le filtre MCP

**XS · Lecture du code** · [MCPServersPanel.tsx L65](../src/components/settings/mcp/MCPServersPanel.tsx#L65) · [MCPServersPanel.tsx L174](../src/components/settings/mcp/MCPServersPanel.tsx#L174)

Après une recherche par nom d’outil, l’ouverture du catalogue réaffiche tous les outils. Une seconde saisie est nécessaire pour retrouver la ligne.

**Correction et contrôle** — Préremplir le filtre lorsque le terme correspond à un outil et permettre de l’effacer, y compris dans les petits catalogues. Tester aussi une recherche par nom de serveur seul.

### 56 · Reprise de la première page Connect

**XS · Lecture du code** · [ConnectConsumerDialog.tsx L22](../src/components/connect/ConnectConsumerDialog.tsx#L22)

Quand la première lecture échoue, l’action « Réessayer » dépend d’un curseur qui n’existe pas encore. Le bouton « Première page » sait déjà relancer la lecture.

**Correction et contrôle** — Renommer le bouton de reprise en cas d’échec sans page. Vérifier la première lecture et une erreur après pagination.

### 57 · Dernière erreur Connect

**XS · Lecture du code** · [ConnectConsumerDialog.tsx L113](../src/components/connect/ConnectConsumerDialog.tsx#L113)

Une erreur de sélection reste prioritaire sur une éventuelle nouvelle erreur de vérification. La tentative récente peut donc sembler avoir échoué pour l’ancien motif.

**Correction et contrôle** — Effacer `selectionError` au lancement de la vérification. Simuler deux erreurs distinctes, puis un succès.

### 58 · Reconnexion Pilot

**S · Lecture du code** · [PilotView.tsx L483](../src/components/settings/views/PilotView.tsx#L483) · [runtime.ts L43](../src/services/macroPilot/runtime.ts#L43) · [runtime.ts L148](../src/services/macroPilot/runtime.ts#L148)

Le bouton de reprise reste actif pendant la tentative. Chaque clic réinitialise l’identité et peut interrompre la synchronisation précédente.

**Corrigé** — Pilot partage une tentative de reconnexion entre les appels simultanés. Le bouton indique « Reconnexion… » et redevient disponible après un échec. [Tests](../src/services/macroPilot/runtime.test.ts)

### 59 · Position après fermeture annulée

**XS · Lecture du code** · [useWindowRestoration.ts L498](../src/hooks/useWindowRestoration.ts#L498) · [useWindowRestoration.ts L525](../src/hooks/useWindowRestoration.ts#L525)

Une fermeture moins de 500 ms après un déplacement annule la sauvegarde différée. Refuser la fermeture ne la reprogramme pas. Une interruption ultérieure peut restaurer l’ancienne position.

**Correction et contrôle** — Réarmer la sauvegarde après refus si elle était en attente. Tester les deux confirmations de fermeture avec une horloge simulée.

### 60 · Renommage d’une conversation disparue

**S · Lecture du code** · [repository.rs L556](../src-tauri/src/db/repository.rs#L556) · [useChatStore.ts L8348](../src/stores/useChatStore.ts#L8348)

La requête SQLite appliquée à un identifiant absent modifie zéro ligne. La fonction renvoie tout de même un succès, et le client peut afficher le titre localement.

**Corrigé** — Le dépôt vérifie le nombre de lignes concernées. Il accepte un titre changé ou identique et signale un identifiant absent. [Tests](../src-tauri/src/db/repository.rs)

### 61 · Diagnostic de disponibilité de Claude

**XS · Lecture du code** · [profile.rs L251](../src-tauri/src/agsdl_host_claude/profile.rs#L251) · [mod.rs L272](../src-tauri/src/agsdl_host_claude/mod.rs#L272) · [mod.rs L363](../src-tauri/src/agsdl_host_claude/mod.rs#L363)

Pour le profil contrôlé, la préparation distingue une plateforme non qualifiée d’une installation absente. La commande de statut convertit les deux cas en `CLAUDE_NOT_INSTALLED`.

**Correction et contrôle** — Conserver le motif dans le statut IPC tout en laissant le catalogue ignorer les profils indisponibles. Tester plateforme non prise en charge et installation manquante séparément.

### 62 · Recherche sur des noms Unix

**XS · Lecture du code** · [operations.rs L2430](../src-tauri/src/fs/operations.rs#L2430)

Le parcours convertit le nom natif en texte avec remplacement avant de lire les métadonnées. Une correspondance sur un nom non UTF-8 peut interrompre la recherche complète.

**Correction et contrôle** — Conserver le nom natif pour la lecture et réserver la conversion à l’affichage et au classement. Tester un répertoire mixte sous Unix.

### 63 · Branche Git sous WSL

**XS · Lecture du code** · [operations.rs L717](../src-tauri/src/git/operations.rs#L717)

`HEAD(test)` est un nom de branche accepté par Git. Le parseur de statut WSL classe tout préfixe `HEAD(` comme une tête détachée.

**Correction et contrôle** — Reconnaître les marqueurs réels du statut détaché. Tester `## HEAD(test)`, une branche avec suivi et `## HEAD (no branch)`.

## Performances et outillage

### 64 · Petites pièces jointes

**XS · Reproduit** · [conversationFileAttachments.ts L259](../src/services/conversationFileAttachments.ts#L259) · [conversationFileAttachments.ts L271](../src/services/conversationFileAttachments.ts#L271)

Importer un fichier texte de 5 Kio a provoqué deux lectures de 5 120 octets par `arrayBuffer()`. Jusqu’à 8 Kio, l’échantillon couvre déjà tout le fichier.

**Correction et contrôle** — Réutiliser le texte complet après validation. Compter les lectures à 5 et 8 Kio et conserver le rejet des fichiers binaires. Pour les fichiers plus grands, tester un caractère UTF-8 à cheval sur la limite.

### 65 · Estimation avant envoi

**S · Reproduit** · [contextCompactionOrchestrator.ts L326](../src/services/contextCompactionOrchestrator.ts#L326) · [contextCompactionOrchestrator.ts L384](../src/services/contextCompactionOrchestrator.ts#L384) · [contextCompaction.ts L2421](../src/services/contextCompaction.ts#L2421)

Avec une instruction système et un seul message court, `estimateSerializedPayloadTokens` a reçu quatre fois les mêmes messages en mode `pre_send`. Ce compteur mesure des calculs locaux, sans indiquer le nombre de requêtes facturées.

**Correction vérifiée** — L’orchestrateur réutilise `preflightFootprint` pour les mêmes paramètres. Le [test avant envoi](../src/services/contextCompactionOrchestrator.test.ts) mesure désormais un seul appel au lieu de quatre pour le message court. Il en mesure deux lorsqu’une ancienne lecture est élaguée ou qu’un résumé est créé. Dans le premier cas, la lecture récente est conservée et l’élagage suffit pour envoyer le contexte sans résumé. Le [test du diagnostic](../src/services/contextCompaction.test.ts) vérifie que le motif de dépassement est réévalué même lorsque les messages restent identiques.

### 66 · Lecture d’un seul fournisseur

**M · Lecture du code** · [chat_admission.rs L237](../src-tauri/src/commands/chat_admission.rs#L237) · [repository.rs L2251](../src-tauri/src/db/repository.rs#L2251) · [repository.rs L2191](../src-tauri/src/db/repository.rs#L2191)

À l’admission d’un message, `get_provider_config` construit et trie la liste entière. Lorsque le gestionnaire de configuration est actif, chaque définition non supprimée entraîne une vérification séquentielle de disponibilité de la clé.

**Corrigé** — La requête SQL cible un seul fournisseur. Avec une ou vingt définitions fictives, une seule vérification de disponibilité de clé a lieu. Le gestionnaire construit encore le document de configuration entier en mémoire. [Tests](../src-tauri/src/db/repository.rs)

### 67 · Fenêtres fermées au démarrage

**S · Lecture du code** · [App.tsx L622](../src/App.tsx#L622) · [SettingsModal.tsx L28](../src/components/settings/SettingsModal.tsx#L28) · [CodeFileViewerModal.tsx L20](../src/components/modals/CodeFileViewerModal.tsx#L20)

Les réglages et la visionneuse de code sont montés dès l’affichage de la fenêtre principale. Les imports dynamiques sont donc sollicités avant que chaque composant teste son ouverture.

**Corrigé** — À froid, aucun des deux modules de fenêtre n’est demandé. Les réglages et la visionneuse sont chargés à la première ouverture, les contrôleurs de mise à jour restent actifs. Le test utilise des modules simulés et ne mesure pas la latence du bureau. [Tests](../src/App.test.tsx)

### 68 · Filtrage du catalogue de modèles

**S · Lecture du code** · [ModelDropdown.tsx L37](../src/components/ai/ModelDropdown.tsx#L37) · [ModelDropdown.tsx L43](../src/components/ai/ModelDropdown.tsx#L43) · [ModelDropdown.tsx L67](../src/components/ai/ModelDropdown.tsx#L67)

Le sélecteur parcourt tous les modèles actifs et cherche leurs métadonnées à chaque rendu, même fermé ou avec une recherche vide.

**Corrigé** — Sur 501 modèles, le scénario de recherche et de navigation sollicite 501 fois chacune des deux fonctions de recherche. Fermer le menu, vider la recherche ou naviguer au clavier ne relance pas ces calculs. [Tests](../src/components/ai/ModelDropdown.test.tsx)

### 69 · Compteurs de diagnostics

**XS · Lecture du code** · [AgsdlEditor.tsx L142](../src/components/agsdl/AgsdlEditor.tsx#L142)

À chaque recalcul, l’éditeur parcourt tous les diagnostics pour chaque carte et crée un tableau temporaire par carte.

**Correction et contrôle** — Compter les diagnostics par chemin en un passage. Dédupliquer les chemins au sein d’un même diagnostic. Comparer les compteurs pour une carte sans erreur, un diagnostic partagé et une cible répétée.

### 70 · Citations des réponses

**S · Lecture du code** · [ChatZone.tsx L736](../src/components/chat/ChatZone.tsx#L736)

Quand les citations changent, chaque ligne de réponse montée parcourt la liste jusqu’à trouver une carte système ou atteindre la fin.

**Corrigé** — La liste des citations partage un ensemble d’identifiants entre les réponses. L’ajout et le retrait d’une carte système mettent à jour cet ensemble, sans y inclure les citations ordinaires. [Tests](../src/services/agsdl/conversationArtifacts.test.ts)

### 71 · Tri de la recherche dans les fichiers

**XS · Lecture du code** · [operations.rs L2387](../src-tauri/src/fs/operations.rs#L2387) · [operations.rs L2473](../src-tauri/src/fs/operations.rs#L2473)

Le parcours limite déjà la liste à 600 candidats au maximum. Chaque dossier racine déclenche en plus un tri et une troncature avant le tri final.

**Correction et contrôle** — Retirer le tri intermédiaire après vérification de l’ordre des ex æquo. Comparer le classement et le nombre de tris avec plusieurs racines et plus de 600 correspondances.

### 72 · Démarrage d’un test ciblé

**S · Lecture du code** · [run-tests.mjs L56](../dev/run-tests.mjs#L56) · [run-tests.mjs L270](../dev/run-tests.mjs#L270)

Avec Bun 1.3.14, la médiane de 11 mesures de découverte pour `dev/run-tests.test.ts` passe de 301 ms pour le parcours complet (542 fichiers de test) à 0,07 ms pour la sélection exacte, hors démarrage de Bun et exécution des tests.

**Corrigé** — `--only` lit uniquement les dossiers des chemins demandés et écarte les liens symboliques, les chemins masqués et les répertoires exclus. Les [tests du lanceur](../dev/run-tests.test.ts) comparent les listes obtenues avec les séparateurs Unix et Windows, un filtre partiel et la découverte complète. Avec `--coverage`, le rapport conserve le décompte global grâce à un parcours après les tests.

## Pistes examinées après l’audit

### 73 · Coloration du code pendant la réponse

**S · À confirmer** · [MarkdownRichContent.tsx L358](../src/components/chat/MarkdownRichContent.tsx#L358) · [MarkdownRenderer.tsx L334](../src/components/chat/MarkdownRenderer.tsx#L334)

Pour un bloc sans langage reconnu, `highlightAuto` est recalculé quand son contenu change. Il reste à mesurer la fréquence réelle pendant une réponse progressive.

**Corrigé** — Pour un bloc sans langage reconnu reçu en 32 fragments, la détection automatique intervient une fois à la fin. Le texte intermédiaire est échappé et reste copiable. Les langages reconnus gardent leur coloration pendant la réception. [Tests](../src/components/chat/MarkdownRichContent.test.tsx)

### 74 · Sauvegardes de brouillons identiques

**S · À confirmer** · [ChatZone.tsx L1779](../src/components/chat/ChatZone.tsx#L1779) · [useChatStore.ts L8632](../src/stores/useChatStore.ts#L8632) · [chatLocalSessionState.ts L471](../src/stores/chat/chatLocalSessionState.ts#L471)

Une écriture différée de 250 ms et l’événement `pagehide` peuvent soumettre le même brouillon. La sauvegarde clone l’ensemble des brouillons avant de traiter les écritures.

**Corrigé** — Deux sauvegardes identiques de texte simple, la première déjà confirmée, ne nécessitent plus qu’une copie complète. Le stockage local recevait déjà une seule écriture. Les pièces jointes, le changement d’ordre et les échecs gardent le traitement complet. [Tests](../src/stores/useChatStore.test.ts)

### 75 · Fermeture sans fenêtre principale

**M · À confirmer** · [lib.rs L1274](../src-tauri/src/lib.rs#L1274) · [lib.rs L1282](../src-tauri/src/lib.rs#L1282)

Dans une branche de sortie implicite, le code bloque la sortie avant de rechercher la fenêtre principale. La possibilité que cette fenêtre ait déjà disparu reste à établir sur les plateformes prises en charge.

**Corrigé** — Wry peut demander une sortie implicite après la destruction de la dernière fenêtre. Macro attend l’accord de la fenêtre principale uniquement si elle existe. Un seul des événements de sortie déclenche le nettoyage. Ce scénario a été vérifié dans Tauri sur macOS, Linux ARM64 et Windows x64. [Tests](../src-tauri/src/lib.rs)
