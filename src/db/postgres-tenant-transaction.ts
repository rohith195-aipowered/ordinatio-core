interface QueryResult<Row> { rows: Row[]; }
export interface TenantSqlClient {
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>;
}
interface ReleasableClient extends TenantSqlClient { release(error?: Error): void; }
export interface TenantSqlPool { connect(): Promise<ReleasableClient>; }

/** A transaction-scoped PostgreSQL connection with transaction-local tenant RLS context. */
export class PostgresTenantTransactionRunner {
  constructor(private readonly pool: TenantSqlPool, private readonly tenantId: string) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required for PostgreSQL transactions.");
  }

  async run<T>(operation: (client: TenantSqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('ordinatio.tenant_id', $1, true)", [this.tenantId]);
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (rollbackError) {
        releaseError = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
      }
      if (error instanceof Error) releaseError ??= error;
      throw error;
    } finally {
      client.release(releaseError);
    }
  }
}
