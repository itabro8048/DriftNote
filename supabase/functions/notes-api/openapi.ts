// OpenAPI 3.1 spec served at GET /openapi.json (public, for ChatGPT Custom GPT Actions import).
// Descriptions stay under 300 characters (ChatGPT limit).

const COLORS = ['yellow', 'green', 'pink', 'purple', 'blue', 'gray', 'charcoal'];

export function buildOpenApi(baseUrl: string) {
  const idParam = {
    name: 'id',
    in: 'path',
    required: true,
    description: 'The note id (UUID).',
    schema: { type: 'string', format: 'uuid' },
  };
  const noteResponse = {
    description: 'The note.',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Note' } } },
  };
  const taskIdParam = { ...idParam, description: 'The task id (UUID).' };
  const projectIdParam = { ...idParam, description: 'The project id (UUID).' };
  const taskResponse = {
    description: 'The task.',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Task' } } },
  };
  const projectResponse = {
    description: 'The project.',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Project' } } },
  };
  const listOf = (key: string, ref: string, description: string) => ({
    description,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: { count: { type: 'integer' }, [key]: { type: 'array', items: { $ref: ref } } },
          required: ['count', key],
        },
      },
    },
  });
  const errors = {
    '400': { $ref: '#/components/responses/Error' },
    '401': { $ref: '#/components/responses/Error' },
    '404': { $ref: '#/components/responses/Error' },
  };

  return {
    openapi: '3.1.0',
    info: {
      title: 'DriftNote',
      version: '1.0.0',
      description:
        "The user's personal sticky notes, tasks (the Reminders list) and projects, synced live to their iPhone and Windows desktop. Hebrew or English.",
    },
    servers: [{ url: baseUrl }],
    security: [{ bearerAuth: [] }],
    paths: {
      '/notes': {
        get: {
          operationId: 'listNotes',
          summary: 'List or search notes',
          description:
            'List or search notes. Pinned first, then most recently edited. Trash excluded unless trash=true. q matches every word in title or content (case-insensitive, Hebrew or English).',
          parameters: [
            { name: 'q', in: 'query', description: 'Search words; every word must appear.', schema: { type: 'string' } },
            { name: 'color', in: 'query', schema: { type: 'string', enum: COLORS } },
            { name: 'pinned', in: 'query', schema: { type: 'boolean' } },
            { name: 'on_desktop', in: 'query', description: 'Shown as a Windows desktop widget.', schema: { type: 'boolean' } },
            { name: 'trash', in: 'query', description: 'true = only notes in the Trash.', schema: { type: 'boolean' } },
            { name: 'limit', in: 'query', description: 'Max notes (default 50).', schema: { type: 'integer', minimum: 1, maximum: 200 } },
            { name: 'project_id', in: 'query', description: 'Only notes of this project (UUID), or "none".', schema: { type: 'string' } },
          ],
          responses: {
            '200': {
              description: 'Matching notes.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      count: { type: 'integer' },
                      notes: { type: 'array', items: { $ref: '#/components/schemas/Note' } },
                    },
                    required: ['count', 'notes'],
                  },
                },
              },
            },
            ...errors,
          },
        },
        post: {
          operationId: 'createNote',
          summary: 'Create a note',
          description: 'Create a new note. Needs a title or content. Without a color, it gets one that is not in use yet.',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/NoteInput' } } },
          },
          responses: { '201': noteResponse, ...errors },
        },
      },
      '/notes/{id}': {
        get: {
          operationId: 'getNote',
          summary: 'Get a note',
          description: 'Get one note by id, with its full content.',
          parameters: [idParam],
          responses: { '200': noteResponse, ...errors },
        },
        patch: {
          operationId: 'updateNote',
          summary: 'Update a note',
          description:
            'Change a note. Send only fields to change. title and content REPLACE the old text; to add text, get the note first and send the full new text.',
          parameters: [idParam],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/NoteInput' } } },
          },
          responses: { '200': noteResponse, ...errors },
        },
        delete: {
          operationId: 'deleteNote',
          summary: 'Move a note to the Trash',
          description: 'Move a note to the Trash. It can be restored with restoreNote. Confirm with the user first.',
          'x-openai-isConsequential': true,
          parameters: [idParam],
          responses: { '200': noteResponse, ...errors },
        },
      },
      '/notes/{id}/restore': {
        post: {
          operationId: 'restoreNote',
          summary: 'Restore a note from the Trash',
          description: 'Restore a note from the Trash.',
          parameters: [idParam],
          responses: { '200': noteResponse, ...errors },
        },
      },
      '/tasks': {
        get: {
          operationId: 'listTasks',
          summary: 'List or search tasks',
          description:
            "List tasks (the Reminders list). Default: open tasks, soonest due first, no date last. Dates are plain YYYY-MM-DD; for due today or overdue use due_to=today's date.",
          parameters: [
            { name: 'q', in: 'query', description: 'Search words; every word must appear.', schema: { type: 'string' } },
            { name: 'status', in: 'query', description: 'Default open.', schema: { type: 'string', enum: ['open', 'done', 'all'] } },
            { name: 'due_from', in: 'query', description: 'Due on or after (YYYY-MM-DD).', schema: { type: 'string', format: 'date' } },
            { name: 'due_to', in: 'query', description: 'Due on or before (YYYY-MM-DD).', schema: { type: 'string', format: 'date' } },
            { name: 'project_id', in: 'query', description: 'Only tasks of this project (UUID), or "none".', schema: { type: 'string' } },
            { name: 'trash', in: 'query', description: 'true = only tasks in the Trash.', schema: { type: 'boolean' } },
            { name: 'limit', in: 'query', description: 'Max tasks (default 50).', schema: { type: 'integer', minimum: 1, maximum: 200 } },
          ],
          responses: { '200': listOf('tasks', '#/components/schemas/Task', 'Matching tasks.'), ...errors },
        },
        post: {
          operationId: 'createTask',
          summary: 'Create a task',
          description: 'Create a task in the Reminders list. Needs a title; due_date and project_id are optional.',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskInput' } } },
          },
          responses: { '201': taskResponse, ...errors },
        },
      },
      '/tasks/{id}': {
        get: {
          operationId: 'getTask',
          summary: 'Get a task',
          description: 'Get one task by id.',
          parameters: [taskIdParam],
          responses: { '200': taskResponse, ...errors },
        },
        patch: {
          operationId: 'updateTask',
          summary: 'Update or complete a task',
          description: 'Change a task; send only fields to change. done=true marks it done, done=false opens it again. title and details REPLACE the old text.',
          parameters: [taskIdParam],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskInput' } } },
          },
          responses: { '200': taskResponse, ...errors },
        },
        delete: {
          operationId: 'deleteTask',
          summary: 'Move a task to the Trash',
          description: 'Move a task to the Trash. It can be restored with restoreTask. Confirm with the user first.',
          'x-openai-isConsequential': true,
          parameters: [taskIdParam],
          responses: { '200': taskResponse, ...errors },
        },
      },
      '/tasks/{id}/restore': {
        post: {
          operationId: 'restoreTask',
          summary: 'Restore a task from the Trash',
          description: 'Restore a task from the Trash.',
          parameters: [taskIdParam],
          responses: { '200': taskResponse, ...errors },
        },
      },
      '/projects': {
        get: {
          operationId: 'listProjects',
          summary: 'List projects',
          description: 'List projects (name, color). Notes and tasks can belong to one. Archived projects only with include_archived=true; Trash ones only with include_deleted=true.',
          parameters: [
            { name: 'include_archived', in: 'query', schema: { type: 'boolean' } },
            { name: 'include_deleted', in: 'query', description: 'Also list projects in the Trash.', schema: { type: 'boolean' } },
            { name: 'limit', in: 'query', description: 'Max projects (default 50).', schema: { type: 'integer', minimum: 1, maximum: 200 } },
          ],
          responses: { '200': listOf('projects', '#/components/schemas/Project', 'Projects.'), ...errors },
        },
        post: {
          operationId: 'createProject',
          summary: 'Create a project',
          description: 'Create a project. The name must not match an active project. Without a color, it gets one not in use yet.',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ProjectInput' } } },
          },
          responses: { '201': projectResponse, ...errors },
        },
      },
      '/projects/{id}': {
        get: {
          operationId: 'getProject',
          summary: 'Get a project',
          description: 'Get one project by id.',
          parameters: [projectIdParam],
          responses: { '200': projectResponse, ...errors },
        },
        patch: {
          operationId: 'updateProject',
          summary: 'Rename, recolor or archive a project',
          description: 'Change name, color or archived. Archiving hides it from the filter and never deletes: its notes and tasks keep it. To remove one, use deleteProject.',
          parameters: [projectIdParam],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ProjectInput' } } },
          },
          responses: { '200': projectResponse, ...errors },
        },
        delete: {
          operationId: 'deleteProject',
          summary: 'Move a project to the Trash',
          description: 'Move a project to the Trash. Its notes and tasks are not deleted and keep it, so restoreProject brings everything back. Confirm with the user first.',
          'x-openai-isConsequential': true,
          parameters: [projectIdParam],
          responses: { '200': projectResponse, ...errors },
        },
      },
      '/projects/{id}/restore': {
        post: {
          operationId: 'restoreProject',
          summary: 'Restore a project from the Trash',
          description: 'Restore a project from the Trash.',
          parameters: [projectIdParam],
          responses: { '200': projectResponse, ...errors },
        },
      },
    },
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      schemas: {
        Note: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            title: { type: 'string' },
            content: { type: 'string', description: 'Plain text of the note body. Lines starting with "☐ " / "☑ " are checklist items (open / ticked).' },
            has_formatting: { type: 'boolean', description: 'The user added bold, lists or alignment in the apps.' },
            color: { type: 'string', enum: COLORS },
            pinned: { type: 'boolean', description: 'Shown at the top of the iPhone app.' },
            on_desktop: { type: 'boolean', description: 'Shown as a Windows desktop widget.' },
            project_id: { type: ['string', 'null'], description: 'The project it belongs to, if any.' },
            in_trash: { type: 'boolean' },
            deleted_at: { type: ['string', 'null'], format: 'date-time' },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
          },
          required: ['id', 'title', 'content', 'color', 'pinned', 'on_desktop', 'in_trash', 'created_at', 'updated_at'],
        },
        NoteInput: {
          type: 'object',
          properties: {
            title: { type: 'string', maxLength: 500 },
            content: {
              type: 'string',
              maxLength: 50000,
              description: 'Plain text. "☐ item" / "☑ item" lines show as checkboxes (open / ticked). Replacing it removes formatting the user added in the apps.',
            },
            color: { type: 'string', enum: COLORS },
            pinned: { type: 'boolean' },
            on_desktop: { type: 'boolean' },
            project_id: { type: 'string', description: 'Project UUID (from listProjects); "" = no project.' },
          },
          additionalProperties: false,
        },
        Task: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            title: { type: 'string' },
            details: { type: 'string' },
            project_id: { type: ['string', 'null'] },
            due_date: { type: ['string', 'null'], format: 'date', description: 'A plain date, no time.' },
            done: { type: 'boolean' },
            done_at: { type: ['string', 'null'], format: 'date-time' },
            remind_at: { type: ['string', 'null'], format: 'date-time', description: 'Reminder time (UTC), or null.' },
            in_trash: { type: 'boolean' },
            deleted_at: { type: ['string', 'null'], format: 'date-time' },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
          },
          required: ['id', 'title', 'details', 'project_id', 'due_date', 'done', 'in_trash', 'created_at', 'updated_at'],
        },
        TaskInput: {
          type: 'object',
          properties: {
            title: { type: 'string', maxLength: 500 },
            details: { type: 'string', maxLength: 5000 },
            due_date: { type: 'string', description: 'YYYY-MM-DD; "" = no date.' },
            project_id: { type: 'string', description: 'Project UUID; "" = no project.' },
            done: { type: 'boolean', description: 'true = done, false = open.' },
            remind_at: {
              type: 'string',
              description: 'Phone reminder at this date and time, with the user\'s UTC offset (2026-12-24T09:00:00+02:00). Repeats every 5 min (max 12) until done. "" = none.',
            },
          },
          additionalProperties: false,
        },
        Project: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            color: { type: 'string', enum: COLORS },
            archived: { type: 'boolean' },
            archived_at: { type: ['string', 'null'], format: 'date-time' },
            in_trash: { type: 'boolean' },
            deleted_at: { type: ['string', 'null'], format: 'date-time' },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
          },
          required: ['id', 'name', 'color', 'archived', 'created_at', 'updated_at'],
        },
        ProjectInput: {
          type: 'object',
          properties: {
            name: { type: 'string', maxLength: 100 },
            color: { type: 'string', enum: COLORS },
            archived: { type: 'boolean', description: 'true = archive (hide), false = bring back.' },
          },
          additionalProperties: false,
        },
        Error: {
          type: 'object',
          properties: { error: { type: 'string' } },
          required: ['error'],
        },
      },
      responses: {
        Error: {
          description: 'Error.',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
        },
      },
    },
  };
}
