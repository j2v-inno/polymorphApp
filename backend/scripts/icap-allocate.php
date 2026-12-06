<?php

// Local demo setup: allocates users (by email) to every task of the iCAP workflow, so the
// iCap page can claim candidates at any stage as them. Safe to run again.
// Usage (from be/): ICAP_EMAILS="a@x.com,b@y.com" php artisan tinker ../transapp/backend/scripts/icap-allocate.php
// Optional: ICAP_PROJECT (default DEMO), ICAP_WORKFLOW (default ICAP_HIRE).

$projectCode = getenv('ICAP_PROJECT') ?: 'DEMO';
$workflowCode = getenv('ICAP_WORKFLOW') ?: 'ICAP_HIRE';
$emails = array_filter(array_map('trim', explode(',', getenv('ICAP_EMAILS') ?: 'test.user01@test.local')));

$project = \App\Model\Project::where('code', $projectCode)->firstOrFail();
$workflow = \App\Model\Workflow::where('project_id', $project->id)->where('code', $workflowCode)->firstOrFail();
$tasks = \App\Model\Task::where('workflow_id', $workflow->id)->orderBy('task_order')->get();

foreach ($emails as $email) {
    $user = \App\Model\User::whereRaw('LOWER(email) = ?', [mb_strtolower($email)])->first();
    if (! $user) {
        echo "skipped {$email}: no such user\n";

        continue;
    }

    foreach ($tasks as $task) {
        \Illuminate\Support\Facades\DB::table('user_task_allocation')->updateOrInsert(
            ['user_id' => $user->id, 'task_id' => $task->id],
            ['project_id' => $project->id, 'workflow_id' => $workflow->id, 'list_un_allocated_files' => 1]
        );
    }

    echo "allocated {$email} to {$tasks->count()} {$workflowCode} tasks\n";
}

// Cached user/task lookups would hide the new rows until they expire.
\Illuminate\Support\Facades\Artisan::call('cache:clear');
