---
description: Confirme que le plugin opencode-todo-sync est integre et fonctionnel, resume le projet (court), ou donne tout le detail avec "stat".
agent: build
---

Reponds en francais, de facon concise et structuree en listes a puces.

1. Les outils suivants doivent etre disponibles, fournis par le plugin opencode-todo-sync :
   todo_read, todo_stat, todo_add, todo_update, todo_done, todo_audit.
2. Si tu n'as pas encore ces outils, signale-le et arrete-toi.
3. Appelle dans l'ordre : todo_stat, puis todo_read.
4. Si les deux appels ont reussi et retourne un plan/to-do cohérent, affiche exactement :
   "Plugin opencode-todo-sync : integre et fonctionnel ✔"
   Sinon, explique clairement ce qui manque (outils absents, fichier .opencode/todo.json
   manquant, version d'OpenCode trop ancienne).
5. Produis ensuite le resume du projet :
   - stack ou methode detectee (utilise les faits de l'audit si disponibles),
   - phase du plan et son statut,
   - focus courant (current_focus),
   - repartition des taches par statut: pending / in_progress / completed / blocked.

6. Si la commande est invoquee avec "stat" (ou "--stat" ou "statut"), ajoute le bloc complet :
   - derniere utilisation: date et heure (last_usage.file_mtime et last_updated),
   - dernier fichier modifie: chemin et date,
   - tous les todos restants (pending, in_progress, blocked) avec priorite et phase,
   - verdict de coherence plan et todos: ok, sinon liste des issues,
   - plan et todos a jour: oui / non (up_to_date).

$ARGUMENTS