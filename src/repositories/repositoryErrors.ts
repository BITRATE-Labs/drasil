import { Prisma } from '../db/prisma';
import { RepositoryError } from './BaseRepository';

function operationFailure(error: unknown, operation: string): string {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return (
      'Database error during ' + operation + ': ' + error.message + ' (Code: ' + error.code + ')'
    );
  }
  return error instanceof Error
    ? 'Unexpected error during ' + operation + ': ' + error.message
    : 'Unknown error during ' + operation;
}

export function handleRepositoryError(error: unknown, operation: string): never {
  console.error('Repository error during ' + operation + ':', error);
  throw new RepositoryError(operationFailure(error, operation), error);
}
