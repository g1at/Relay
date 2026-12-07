'use strict';

// Runs in the full memory-page smoke fixture, including the actual overview and select controls.
module.exports = async function checkProjectScopeEdgeCases({act, check, click, waitFor, refreshLibrary, selectMemoryTab}) {
  const choose = async id => {
    await click('#memory-scope-filter .cs-trigger');
    await click(`#memory-scope-filter .cs-option[data-value="${id}"]`);
  };
  await act(`
    const f = memoryFixture;
    f.beforeScopeEdges = structuredClone({items:f.items, files:f.files, revisions:f.revisions, archivedItems:f.archivedItems, reads:f.reads, projects:f.projects});
    const projectId = 'project-relay';
    const oldId = { projectId, status:'superseded', health:{state:'inactive'} };
    f.items.push(
      {...oldId, file:'retired-project-scope.md', scope:'retired'},
      {...oldId, file:'legacy-global.md', scope:'global'},
      {...oldId, file:'project-history.md', scope:'project'}
    );
    f.archivedItems.push({file:'archived-in-project.md', archiveId:'archived-edge', meta:{scope:'project', projectId}});
    const foreignTarget = 'note-4.md';
    const draft = {...f.items.find(item => item.file === 'candidate-new.md'), file:'invalid-scope-target.md',
      replaces:[{file:foreignTarget, revision:f.revisions[foreignTarget]}]};
    f.items.push(draft); f.files[draft.file] = '候选正文'; f.revisions[draft.file] = 'invalid-target-revision';
    f.projects.push({id:'empty-project',name:'空项目'});
  `);
  try {
    await refreshLibrary();
    await selectMemoryTab('trash');
    await check('usableRecordsFromEveryProjectStayOutsideTrash',
      "!document.querySelector('[data-list] [data-memory-file=\"note-4.md\"]')");
    await choose('project-relay');
    await selectMemoryTab('trash', {expand:false});
    await check('oldProjectIdDoesNotAssignGlobalOrRetiredRecordsToAProject',
      "!!document.querySelector('[data-memory-file=\"project-history.md\"]') && !document.querySelector('[data-memory-file=\"legacy-global.md\"], [data-memory-file=\"retired-project-scope.md\"]')");
    await check('scopedTrashIncludesBothHistoricalAndArchivedProjectItems',
      "document.querySelectorAll('[data-list] [data-memory-file]').length===2 && !!document.querySelector('[data-memory-file=\"archived-in-project.md\"]') && document.querySelector('[data-memory-tab=trash] .mem-count').textContent==='2'");
    await selectMemoryTab('pending', {expand:false});
    await act('memoryFixture.reads=[];');
    await click('[data-memory-file="invalid-scope-target.md"] [data-memory-review]');
    await waitFor("!!document.querySelector('[data-memory-file=\"invalid-scope-target.md\"] [data-memory-approve]')");
    await check('aDamagedCandidateCannotPreviewOrApproveAnUnrelatedProjectTarget',
      "document.querySelector('[data-memory-file=\"invalid-scope-target.md\"] [data-memory-approve]').disabled && !memoryFixture.reads.includes('note-4.md') && !document.querySelector('.mem-merge-old').textContent.includes('note-4.md')");
    await choose('empty-project');
    await check('projectsWithNoMemoryRemainSelectableAndHaveZeroPending',
      "document.querySelector('[data-memory-heading]').textContent==='空项目 项目记忆' && document.querySelector('[data-memory-tab=pending] .mem-count').textContent==='0' && !document.querySelector('.mem-candidate')");
  } finally {
    await act('Object.assign(memoryFixture,memoryFixture.beforeScopeEdges);delete memoryFixture.beforeScopeEdges;');
    await choose('all');
    await refreshLibrary();
    await selectMemoryTab('active', {expand:false});
  }
};
