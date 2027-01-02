import { authenticateRequest } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import {
  commitStatement,
  listStatementBatches,
  previewStatement,
  undoStatement,
} from '@/lib/cashflow/statement-import';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * POST /api/cashflow/import
 *
 * The body is multipart form data with `file`, `accountId`, `fileType` and `mode`
 * (`preview` or `commit`), because a statement is a file and base64 in JSON would
 * inflate it by a third and blow the JSON body cap.
 *
 * GET /api/cashflow/import
 *
 * The recent batches, so the screen can offer an undo.
 *
 * DELETE /api/cashflow/import?batchId=<uuid>
 *
 * Reverses an import.
 *
 * PDF text extraction runs here, on the server, because the browser has no PDF parser
 * worth shipping and the file never needs to be stored.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 5 MB, matching the file limits the rest of the app already advertises. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  try {
    return ok({ batches: await listStatementBatches(auth.user.id) });
  } catch (error) {
    return handleRouteError(error);
  }
};

export const POST = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return failure(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      'Send the statement as multipart form data with a file field.'
    );
  }

  const file = form.get('file');
  const accountId = form.get('accountId');
  const mode = form.get('mode');
  const declaredType = form.get('fileType');

  if (!(file instanceof File)) {
    return failure(400, ERROR_CODES.VALIDATION_ERROR, 'No file was sent.');
  }

  if (typeof accountId !== 'string' || !accountId) {
    return failure(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      'Choose the account this statement belongs to.'
    );
  }

  if (file.size > MAX_FILE_BYTES) {
    return failure(
      413,
      ERROR_CODES.VALIDATION_ERROR,
      `That file is ${Math.ceil(file.size / 1024 / 1024)} MB. Keep it under 5 MB.`
    );
  }

  /**
   * CSV is the fallback, and only a `.pdf` extension or an explicit `pdf` makes it a
   * PDF. The extension is checked as well as the declared type because a browser
   * sometimes sends `application/octet-stream` for both, and a statement that arrives
   * as octet-stream is still a statement.
   */
  const name = file.name.toLowerCase();
  const fileType: 'csv' | 'pdf' = declaredType === 'pdf' || name.endsWith('.pdf') ? 'pdf' : 'csv';

  try {
    const buffer = Buffer.from(await file.arrayBuffer());

    /**
     * The PDF text is extracted before the parser sees it.
     *
     * `unpdf` is the serverless build of pdfjs and runs without a worker, which is what
     * makes it usable in a route handler. A parse failure is a 422 naming the file,
     * not a 500: the file is the problem, and the user can act on that.
     */
    let content: string;
    if (fileType === 'pdf') {
      try {
        const { extractText, getDocumentProxy } = await import('unpdf');
        const document = await getDocumentProxy(new Uint8Array(buffer));
        const extracted = await extractText(document, { mergePages: true });
        content = extracted.text;
      } catch (error) {
        return failure(
          422,
          ERROR_CODES.VALIDATION_ERROR,
          `Could not read that PDF. ${error instanceof Error ? error.message : 'It may be password protected or a scan.'}`
        );
      }
    } else {
      content = buffer.toString('utf8');
    }

    if (mode === 'commit') {
      return ok(
        await commitStatement({
          userId: auth.user.id,
          accountId,
          fileName: file.name,
          fileType,
          content,
        })
      );
    }

    return ok(
      await previewStatement({
        userId: auth.user.id,
        accountId,
        fileType,
        content,
      })
    );
  } catch (error) {
    return handleRouteError(error);
  }
};

export const DELETE = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const batchId = new URL(request.url).searchParams.get('batchId');

  if (!batchId) {
    return failure(400, ERROR_CODES.VALIDATION_ERROR, 'batchId is required.');
  }

  try {
    const result = await undoStatement(auth.user.id, batchId);

    if (result.error) {
      /**
       * 409 for "already undone" and 404 for "not yours", because the client shows
       * different copy: one is a stale screen, the other is a wrong id.
       */
      const status = result.error.includes('already undone') ? 409 : 404;
      return failure(status, ERROR_CODES.VALIDATION_ERROR, result.error);
    }

    return ok({ undone: result.undone });
  } catch (error) {
    return handleRouteError(error);
  }
};
