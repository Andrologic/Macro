# Macro · Audit des gains rapides

29 décembre 2026 · Révision `a87b1fcad` · 75 améliorations proposées

> **Suivi des corrections** — Les 44 fiches XS ont été traitées dans les
> commits `2077677c6`, `577825329`, `0fdfd1eb6` et `89a8ef7d1`. Il reste
> 27 fiches S et 4 fiches M, dont les pistes à confirmer. Les observations
> et les numéros de ligne ci-dessous décrivent la révision initiale.

**Commencer par les rappels, les archives et la dictée (01 à 03).** Les trois
défauts sont reproductibles et chacun se corrige à un endroit précis. Ils
touchent directement l’heure choisie, les résultats déjà obtenus et le moment
où le micro est libéré.

**Deux autres cas méritent une priorité élevée malgré un effort supérieur.**
Une notification peut disparaître sans laisser de trace (08). Au lancement
d’un système, une saisie destinée à une version peut partir avec une autre
(09). Ces deux corrections demandent de tester plusieurs transitions.

## Ordre de travail conseillé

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

## Comment lire les constats

- **Reproduit** · 34 comportements observés dans des scénarios isolés avec
  données synthétiques, dont 19 corrections estimées XS. Les tests emploient
  des composants réels et, selon le cas, des doublures du transport, du matériel
  ou de la couche native.
- **Lecture du code** · 38 points étayés par les chemins d’exécution, parfois
  par un calcul ou un essai isolé de la primitive concernée. Leur effet complet
  dans l’application reste à vérifier.
- **À confirmer** · 3 hypothèses avec une expérience à mener avant de décider.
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
- [Pistes à vérifier en conditions réelles](#pistes-à-vérifier-en-conditions-réelles) · 73 à 75

## Vérifications et limites

Les deux séries ciblées de `bun run test --concurrency=3 --only …` ont réussi
sur 34 fichiers de tests existants. L’audit `bun run i18n:audit` a réussi pour
les six langues du dépôt. Ces contrôles ne couvrent pas tous les scénarios
ci-dessous. Des essais temporaires complémentaires ont exercé les composants,
les services et les états locaux, notamment avec un DOM simulé, React Profiler
et un terminal de test.

L’audit ne comprend ni essai visuel du bureau Tauri, ni utilisation d’un
microphone réel, ni exécution de la suite Rust complète. Les contrôles
proposés dans chaque fiche indiquent comment vérifier la correction.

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

**Correction et contrôle** — À l’ouverture, fermer les toasts visibles sans annuler les envois exclusifs au bureau. Vérifier le repli en cas d’échec et conserver l’annulation des événements explicitement résolus.

### 09 · Lancement · Séparer les entrées par version

**S · Reproduit** · [ArchitectLaunchDialog.tsx L118](../src/components/operate/ArchitectLaunchDialog.tsx#L118) · [ArchitectLaunchDialog.tsx L263](../src/components/operate/ArchitectLaunchDialog.tsx#L263) · [ArchitectLaunchDialog.tsx L410](../src/components/operate/ArchitectLaunchDialog.tsx#L410)

Un texte saisi pour la V1 reste dans le champ de la V2. Dans le parcours texte libre ou JSON, il peut partir avec la nouvelle version. Les champs structurés sont déjà réinitialisés.

**Correction et contrôle** — Isoler la saisie par version ou la vider avec confirmation si elle est renseignée. Passer de V1 à V2, puis simuler une erreur sur V2 et conserver sa saisie pour la relance.

### 10 · Historique · Éviter les rendus sans changement

**S · Reproduit** · [ConversationArchive.tsx L204](../src/components/chat/ConversationArchive.tsx#L204)

Dix modifications du seul brouillon ont provoqué dix nouveaux rendus d’une ligne de conversation isolée. La ligne s’abonne à tout l’état du chat pour lire cinq fonctions.

**Correction et contrôle** — Sélectionner les cinq actions avec `useShallow` ou des sélecteurs individuels. Refaire la mesure avec React Profiler, puis vérifier le renommage, la suppression et les exports.

## Architect et Operate

### 11 · Chargements concurrents

**S · Reproduit** · [useArchitectLibraryStore.ts L82](../src/stores/useArchitectLibraryStore.ts#L82) · [useArchitectLibraryStore.ts L141](../src/stores/useArchitectLibraryStore.ts#L141) · [ArchitectLibraryNavigator.tsx L254](../src/components/architect/ArchitectLibraryNavigator.tsx#L254)

Avec deux sélections rapides, B termine sa lecture, puis A répond. Le cache de A reste en état `loading` malgré sa réponse. L’arbre utilise ce cache.

**Correction et contrôle** — Publier le résultat dans le cache du projet selon son propre compteur. Réserver le compteur global à la sélection. Vérifier A puis B avec réponses inversées et deux lectures successives de A.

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

**Correction et contrôle** — Recueillir les succès et les erreurs par projet et par système. Laisser lancer B, signaler la liste partielle et proposer de recharger A. Distinguer une liste vide d’un échec total.

### 15 · Place laissée à la conversation

**S · Reproduit** · [App.tsx L237](../src/App.tsx#L237) · [App.tsx L593](../src/App.tsx#L593) · [PanelResizer.tsx L15](../src/components/layout/PanelResizer.tsx#L15)

À 700 px de largeur, Operate accepte un panneau droit de 600 px. En comptant le séparateur de 6 px, le centre ne dispose plus que de 94 px avant les autres marges.

**Correction et contrôle** — Pour le graphe d’Operate, reprendre le plafond temporaire d’Architect. Vérifier une largeur de 350 px à 700 px, puis le retour aux 600 px enregistrés quand la fenêtre s’élargit.

### 16 · Heure locale inexistante

**S · Reproduit** · [operateColumnModel.ts L132](../src/components/operate/operateColumnModel.ts#L132) · [OperateSnooze.tsx L93](../src/components/operate/OperateSnooze.tsx#L93)

Dans le fuseau Europe/Paris, le 28 mars 2027, 2 h 30 et 3 h 30 donnent le même instant. Une saisie peut ainsi être décalée sans avertissement.

**Correction et contrôle** — Relire les composantes locales après construction de la date. Signaler une heure inexistante et accepter 3 h 30. Préserver les heures valides des jours ordinaires.

### 17 · Avertissement de report

**S · Reproduit** · [OperateSnooze.tsx L28](../src/components/operate/OperateSnooze.tsx#L28) · [OperateSnooze.tsx L45](../src/components/operate/OperateSnooze.tsx#L45)

Pour une échéance dans 61 minutes, ouvrir le menu, attendre deux minutes puis reporter d’une heure dépasse la limite. Le pictogramme utilise l’heure d’ouverture, le report utilise l’heure du clic.

**Correction et contrôle** — Actualiser les choix au franchissement de l’échéance et revérifier au clic. Tester avec une horloge simulée en laissant le choix possible.

### 18 · Recherche dans les diagnostics

**XS · Lecture du code** · [Diagnostics030.tsx L16](../src/components/agsdl/Diagnostics030.tsx#L16) · [Diagnostics030.tsx L30](../src/components/agsdl/Diagnostics030.tsx#L30)

L’explication traduite est affichée mais absente du filtre. Une recherche sur les mots lus à l’écran peut donc ne rien trouver.

**Correction et contrôle** — Inclure l’explication localisée dans le filtre et réutiliser le texte pour le rendu. Tester une expression présente uniquement dans la traduction.

### 19 · Distinguer les systèmes homonymes

**S · Reproduit** · [ArchitectLaunchDialog.tsx L38](../src/components/operate/ArchitectLaunchDialog.tsx#L38) · [ArchitectLaunchDialog.tsx L331](../src/components/operate/ArchitectLaunchDialog.tsx#L331) · [GroupCombobox.tsx L275](../src/components/ui/GroupCombobox.tsx#L275)

Le lanceur regroupe les systèmes de tous les projets sous leur seul nom. Deux projets avec un système « Revue » produisent des choix visuellement identiques.

**Correction et contrôle** — Conserver le nom du projet dans le catalogue et l’ajouter aux choix ambigus. Vérifier que chacun des deux choix lance le système du bon projet.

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

**Correction et contrôle** — Conserver les deux causes en respectant les règles d’arrêt et de persistance. Vérifier que l’erreur du fournisseur reste identifiable et que l’échec d’écriture reste visible.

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

**Correction et contrôle** — Conserver le texte, afficher l’erreur dans le dialogue et empêcher le double envoi. Simuler un rejet puis une réussite.

### 29 · Nettoyage après suppression

**XS · Lecture du code** · [ConversationArchive.tsx L930](../src/components/chat/ConversationArchive.tsx#L930)

Après suppression réussie, une erreur de nettoyage de l’archive est écrite directement en français. La ligne supprimée peut aussi avoir quitté l’écran avant la réponse.

**Correction et contrôle** — Signaler séparément ce succès partiel via une traduction et une notification persistante. Vérifier le message après disparition de la ligne, en français et en anglais.

### 30 · Défilement entre deux fils

**S · Lecture du code** · [ChatZone.tsx L2000](../src/components/chat/ChatZone.tsx#L2000)

Les deux rappels d’animation du saut en bas d’un fil restent programmés quand le fil change. Le premier peut déplacer le suivant ou effacer sa demande de défilement.

**Correction et contrôle** — Annuler les deux rappels au nettoyage de l’effet et valider l’identité du fil. Basculer de A à B entre les deux images et ouvrir ensuite un résultat de recherche.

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

**Correction et contrôle** — Afficher le bilan exact et permettre de reprendre les éléments restants. Vérifier trois cibles, un échec au milieu et un modèle exclu par le filtre.

### 35 · Suggestion réactivée au retour

**XS · Reproduit** · [ModelsSettings.tsx L1127](../src/components/settings/views/ai/ModelsSettings.tsx#L1127) · [ModelsSettings.tsx L1148](../src/components/settings/views/ai/ModelsSettings.tsx#L1148)

Choisir une suggestion avec la flèche, quitter le champ, y revenir et presser Entrée remplace le texte par l’ancienne suggestion.

**Correction et contrôle** — Réinitialiser l’index au départ du champ. Vérifier le retour par Tab, la sélection volontaire au clavier et le clic à la souris.

### 36 · Canal de mise à jour incohérent

**S · Reproduit** · [UpdateChannelSettings.tsx L87](../src/components/settings/views/UpdateChannelSettings.tsx#L87) · [UpdateChannelSettings.tsx L201](../src/components/settings/views/UpdateChannelSettings.tsx#L201)

Une initialisation lente peut réafficher Stable après l’enregistrement d’Aperçu. Le test obtient une préférence enregistrée différente du choix visible.

**Correction et contrôle** — Dissocier la lecture du canal de l’initialisation et empêcher qu’une lecture ancienne écrase un choix récent. Vérifier les deux ordres de résolution.

### 37 · Durée de dictée mémorisée

**S · Reproduit** · [useSpeechToTextStore.ts L125](../src/stores/useSpeechToTextStore.ts#L125) · [providerSelection.ts L7](../src/services/speech/providerSelection.ts#L7)

Après être passé d’un service réglé à 300 s à un autre plafonné à 120 s, on retrouve le premier réglé à 120 s.

**Correction et contrôle** — Stocker la préférence et calculer la limite effective par service. Vérifier 300 → 120 → 300 après changement et redémarrage.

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

**Correction et contrôle** — Gérer le rejet aux deux entrées et proposer de relancer le nettoyage. Vérifier la reprise après un échec, puis le contrôle du canal.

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

**Correction et contrôle** — Faire passer les deux gestes par le même gestionnaire. Vérifier les deux panneaux après ouverture et après agrandissement, en conservant le cas spécifique d’Operate.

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

**Correction et contrôle** — Afficher l’erreur pertinente dans la fenêtre active avec une seule annonce. Simuler un rejet, vérifier le DOM accessible, puis contrôler avec un lecteur d’écran.

## Terminal, intégrations et fiabilité du bureau

### 52 · Recherche sur les lignes longues

**M · Reproduit** · [terminalSearch.ts L78](../src/services/terminalSearch.ts#L78)

Avec un terminal de dix colonnes, `12345678abcdef` est coupé après `ab`. Rechercher `abcd` ne donne rien, alors que `cdef` est trouvé.

**Correction et contrôle** — Joindre uniquement les lignes marquées `isWrapped`, en gardant les coordonnées des cellules. Tester un vrai saut de ligne et des caractères larges.

### 53 · Dimensions après reconnexion

**S · Lecture du code** · [terminalRuntime.ts L309](../src/services/terminalRuntime.ts#L309) · [terminalRuntime.ts L375](../src/services/terminalRuntime.ts#L375) · [TerminalPanel.tsx L225](../src/components/terminal/TerminalPanel.tsx#L225)

Le terminal mémorise une taille même lorsque le panneau n’a pas encore de session active pour la transmettre. La même taille peut ensuite être ignorée au moment de la reconnexion.

**Correction et contrôle** — Invalider la dernière taille transmise lors du passage à une session active et redemander un ajustement. Vérifier que le pseudo-terminal reçoit une seule fois les dimensions si elles restent constantes.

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

**Correction et contrôle** — Partager la promesse en cours et désactiver le bouton avec un état « Reconnexion… ». Tester le double clic et le retour à l’état disponible après échec.

### 59 · Position après fermeture annulée

**XS · Lecture du code** · [useWindowRestoration.ts L498](../src/hooks/useWindowRestoration.ts#L498) · [useWindowRestoration.ts L525](../src/hooks/useWindowRestoration.ts#L525)

Une fermeture moins de 500 ms après un déplacement annule la sauvegarde différée. Refuser la fermeture ne la reprogramme pas. Une interruption ultérieure peut restaurer l’ancienne position.

**Correction et contrôle** — Réarmer la sauvegarde après refus si elle était en attente. Tester les deux confirmations de fermeture avec une horloge simulée.

### 60 · Renommage d’une conversation disparue

**S · Lecture du code** · [repository.rs L556](../src-tauri/src/db/repository.rs#L556) · [useChatStore.ts L8348](../src/stores/useChatStore.ts#L8348)

La requête SQLite appliquée à un identifiant absent modifie zéro ligne. La fonction renvoie tout de même un succès, et le client peut afficher le titre localement.

**Correction et contrôle** — Contrôler `rows_affected()` et signaler la disparition de la conversation. Couvrir un titre identique, un titre différent et un identifiant absent.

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

**Correction et contrôle** — Réutiliser `preflightFootprint` pour la première estimation si tous les paramètres coïncident. Recalculer après modification du contexte. Comparer les appels et les décisions de compression sur les mêmes entrées.

### 66 · Lecture d’un seul fournisseur

**M · Lecture du code** · [chat_admission.rs L237](../src-tauri/src/commands/chat_admission.rs#L237) · [repository.rs L2251](../src-tauri/src/db/repository.rs#L2251) · [repository.rs L2191](../src-tauri/src/db/repository.rs#L2191)

À l’admission d’un message, `get_provider_config` construit et trie la liste entière. Lorsque le gestionnaire de configuration est actif, chaque définition non supprimée entraîne une vérification séquentielle de disponibilité de la clé.

**Correction et contrôle** — Partager la conversion avec la liste et ne charger que le fournisseur demandé. Comparer le nombre de lectures avec un puis vingt fournisseurs fictifs. Respecter les configurations anciennes, désactivées et supprimées.

### 67 · Fenêtres fermées au démarrage

**S · Lecture du code** · [App.tsx L622](../src/App.tsx#L622) · [SettingsModal.tsx L28](../src/components/settings/SettingsModal.tsx#L28) · [CodeFileViewerModal.tsx L20](../src/components/modals/CodeFileViewerModal.tsx#L20)

Les réglages et la visionneuse de code sont montés dès l’affichage de la fenêtre principale. Les imports dynamiques sont donc sollicités avant que chaque composant teste son ouverture.

**Correction et contrôle** — Conditionner leur montage à l’état d’ouverture et conserver les contrôleurs de mise à jour actifs. Mesurer les modules évalués au démarrage à froid et le délai à la première ouverture.

### 68 · Filtrage du catalogue de modèles

**S · Lecture du code** · [ModelDropdown.tsx L37](../src/components/ai/ModelDropdown.tsx#L37) · [ModelDropdown.tsx L43](../src/components/ai/ModelDropdown.tsx#L43) · [ModelDropdown.tsx L67](../src/components/ai/ModelDropdown.tsx#L67)

Le sélecteur parcourt tous les modèles actifs et cherche leurs métadonnées à chaque rendu, même fermé ou avec une recherche vide.

**Correction et contrôle** — Éviter la recherche de métadonnées sans terme et mémoriser les choix. Mesurer les appels avec un grand catalogue. Vérifier l’ordre, la sélection au clavier dès l’ouverture et la recherche par famille.

### 69 · Compteurs de diagnostics

**XS · Lecture du code** · [AgsdlEditor.tsx L142](../src/components/agsdl/AgsdlEditor.tsx#L142)

À chaque recalcul, l’éditeur parcourt tous les diagnostics pour chaque carte et crée un tableau temporaire par carte.

**Correction et contrôle** — Compter les diagnostics par chemin en un passage. Dédupliquer les chemins au sein d’un même diagnostic. Comparer les compteurs pour une carte sans erreur, un diagnostic partagé et une cible répétée.

### 70 · Citations des réponses

**S · Lecture du code** · [ChatZone.tsx L736](../src/components/chat/ChatZone.tsx#L736)

Quand les citations changent, chaque ligne de réponse montée parcourt la liste jusqu’à trouver une carte système ou atteindre la fin.

**Correction et contrôle** — Partager un ensemble des identifiants de messages associés à `macro-system-artifact:` tant que les citations restent identiques. Vérifier ajout, retrait et citation ordinaire sur plusieurs réponses visibles.

### 71 · Tri de la recherche dans les fichiers

**XS · Lecture du code** · [operations.rs L2387](../src-tauri/src/fs/operations.rs#L2387) · [operations.rs L2473](../src-tauri/src/fs/operations.rs#L2473)

Le parcours limite déjà la liste à 600 candidats au maximum. Chaque dossier racine déclenche en plus un tri et une troncature avant le tri final.

**Correction et contrôle** — Retirer le tri intermédiaire après vérification de l’ordre des ex æquo. Comparer le classement et le nombre de tris avec plusieurs racines et plus de 600 correspondances.

### 72 · Démarrage d’un test ciblé

**S · Lecture du code** · [run-tests.mjs L56](../dev/run-tests.mjs#L56) · [run-tests.mjs L270](../dev/run-tests.mjs#L270)

Même avec un seul chemin exact dans `--only`, le lanceur parcourt le dépôt pour chacune des extensions `.test.ts` et `.test.tsx` avant de filtrer.

**Correction et contrôle** — Mesurer le temps de découverte. Pour un chemin exact, valider directement le fichier dans le dépôt en conservant les exclusions. Comparer `--list` avec chemins Unix et Windows, filtre partiel et sélection complète.

## Pistes à vérifier en conditions réelles

### 73 · Coloration du code pendant la réponse

**S · À confirmer** · [MarkdownRichContent.tsx L358](../src/components/chat/MarkdownRichContent.tsx#L358) · [MarkdownRenderer.tsx L334](../src/components/chat/MarkdownRenderer.tsx#L334)

Pour un bloc sans langage reconnu, `highlightAuto` est recalculé quand son contenu change. Il reste à mesurer la fréquence réelle pendant une réponse progressive.

**Expérience proposée** — Profiler un long bloc reçu par fragments. Si la détection domine le temps de rendu, afficher le texte échappé pendant la réception et colorer à la fin. Vérifier la copie et le rendu final.

### 74 · Sauvegardes de brouillons identiques

**S · À confirmer** · [ChatZone.tsx L1779](../src/components/chat/ChatZone.tsx#L1779) · [useChatStore.ts L8632](../src/stores/useChatStore.ts#L8632) · [chatLocalSessionState.ts L471](../src/stores/chat/chatLocalSessionState.ts#L471)

Une écriture différée de 250 ms et l’événement `pagehide` peuvent soumettre le même brouillon. La sauvegarde clone l’ensemble des brouillons avant de traiter les écritures.

**Expérience proposée** — Compter les copies et écritures pour un texte inchangé après la temporisation. Ignorer uniquement les instantanés déjà confirmés, en conservant l’ordre d’utilisation, les pièces jointes et la reprise après échec.

### 75 · Fermeture sans fenêtre principale

**M · À confirmer** · [lib.rs L1274](../src-tauri/src/lib.rs#L1274) · [lib.rs L1282](../src-tauri/src/lib.rs#L1282)

Dans une branche de sortie implicite, le code bloque la sortie avant de rechercher la fenêtre principale. La possibilité que cette fenêtre ait déjà disparu reste à établir sur les plateformes prises en charge.

**Expérience proposée** — Tracer les événements de fermeture, de disparition de la dernière fenêtre et de sortie explicite. Si le cas existe, assurer une sortie contrôlée qui exécute une seule fois les nettoyages et respecte les refus de fermeture.
