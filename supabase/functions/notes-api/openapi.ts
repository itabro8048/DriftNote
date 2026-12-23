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
        "The user's personal sticky notes, synced live to their iPhone and Windows desktop. Notes may be Hebrew or English.",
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
    },
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      schemas: {
        Note: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            title: { type: 'string' },
            content: { type: 'string', description: 'Plain text of the note body.' },
            has_formatting: { type: 'boolean', description: 'The user added bold, lists or alignment in the apps.' },
            color: { type: 'string', enum: COLORS },
            pinned: { type: 'boolean', description: 'Shown at the top of the iPhone app.' },
            on_desktop: { type: 'boolean', description: 'Shown as a Windows desktop widget.' },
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
              description: 'Plain text. Replacing it removes formatting the user added in the apps.',
            },
            color: { type: 'string', enum: COLORS },
            pinned: { type: 'boolean' },
            on_desktop: { type: 'boolean' },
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
