<?php

// Local demo setup: adds a DART Assessment stage to the iCAP workflow so annotators take a different path.
// Registration then sends ROLE_TRACK=ANNOTATOR to DART and everyone else to iCAP; DART PASS goes to HR, anything
// else to Rejected. Safe to run again. Usage (from be/): php artisan tinker ../transapp/backend/scripts/icap-add-dart.php

use App\Model\Task;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;

$projectCode = getenv('ICAP_PROJECT') ?: 'DEMO';
$workflowCode = getenv('ICAP_WORKFLOW') ?: 'ICAP_HIRE';

$project = \App\Model\Project::where('code', $projectCode)->firstOrFail();
$workflow = \App\Model\Workflow::where('project_id', $project->id)->where('code', $workflowCode)->firstOrFail();
$task = fn (string $code) => Task::where('workflow_id', $workflow->id)->where('code', $code)->firstOrFail();

$registration = $task('REGISTRATION');
$icap = $task('ICAP_ASSESSMENT');
$hr = $task('HR_INTRO');
$rejected = $task('REJECTED');

$rule = fn (string $field, string $value) => json_encode([
    'condition' => 'AND',
    'rules' => [['id' => $field, 'field' => $field, 'type' => 'string', 'input' => 'text', 'operator' => 'equal', 'value' => $value]],
    'valid' => true,
]);

DB::transaction(function () use ($workflow, $registration, $icap, $hr, $rejected, $rule) {
    $dart = Task::where('workflow_id', $workflow->id)->where('code', 'DART_ASSESSMENT')->first();

    if (! $dart) {
        // Every stage after iCAP moves down one place so DART sits beside it.
        Task::where('workflow_id', $workflow->id)->where('task_order', '>', $icap->task_order)->increment('task_order');

        $dart = $icap->replicate();
        $dart->code = 'DART_ASSESSMENT';
        $dart->name = 'DART Assessment';
        $dart->task_uid = uuid();
        $dart->task_order = $icap->task_order + 1;
        $dart->meta_data_to_edit_in_processing_page = json_encode(['mandatory' => ['DART_RESULT'], 'optional' => ['DART_SCORE']]);
        $dart->save();
        echo "created DART_ASSESSMENT (task {$dart->id})\n";
    }

    $edge = function (Task $from, Task $to, ?string $expression, string $remarks) {
        DB::table('task_next_tasks')->updateOrInsert(
            ['task_id' => $from->id, 'next_task_id' => $to->id],
            ['input_source' => 'T', 'meta_data_expression' => $expression, 'remarks' => $remarks]
        );
    };

    $edge($registration, $dart, $rule('ROLE_TRACK', 'ANNOTATOR'), 'Annotator track');
    $edge($registration, $icap, 'none_of_the_above', 'Engineer and other tracks');
    $edge($dart, $hr, $rule('DART_RESULT', 'PASS'), 'Passed DART');
    $edge($dart, $rejected, 'none_of_the_above', 'Failed DART');

    // Whoever is allocated to iCAP Assessment works DART too.
    foreach (DB::table('user_task_allocation')->where('task_id', $icap->id)->get() as $allocation) {
        DB::table('user_task_allocation')->updateOrInsert(
            ['user_id' => $allocation->user_id, 'task_id' => $dart->id],
            ['project_id' => $allocation->project_id, 'workflow_id' => $allocation->workflow_id, 'list_un_allocated_files' => $allocation->list_un_allocated_files]
        );
    }
});

// Task graphs are cached by uid; stale entries would keep the old routing.
Artisan::call('cache:clear');
echo "DART stem ready\n";
