const tables = {
  api_keys: [],
  users: [],
};

let nextId = 1;

function project(row, columns) {
  if (!columns || columns === '*') return { ...row };
  const projected = {};
  for (const column of columns.split(',').map((part) => part.trim())) {
    projected[column] = Object.prototype.hasOwnProperty.call(row, column) ? row[column] : null;
  }
  return projected;
}

class Query {
  constructor(table) {
    this.table = table;
    this.filters = [];
    this.operation = 'select';
    this.payload = null;
    this.columns = '*';
  }

  select(columns) {
    if (this.operation === 'insert' || this.operation === 'update') {
      this.columns = columns ?? '*';
      return this;
    }
    this.operation = 'select';
    this.columns = columns ?? '*';
    return this;
  }

  insert(payload) {
    this.operation = 'insert';
    this.payload = payload;
    return this;
  }

  update(payload) {
    this.operation = 'update';
    this.payload = payload;
    return this;
  }

  delete() {
    this.operation = 'delete';
    return this;
  }

  eq(column, value) {
    this.filters.push({ column, value });
    return this;
  }

  maybeSingle() {
    this.single = 'maybe';
    return this.execute();
  }

  single() {
    this.single = 'single';
    return this.execute();
  }

  then(resolve, reject) {
    return this.execute().then(resolve, reject);
  }

  execute() {
    const matched = () => tables[this.table].filter((row) =>
      this.filters.every((filter) => row[filter.column] === filter.value));

    if (this.operation === 'insert') {
      const incoming = Array.isArray(this.payload) ? this.payload : [this.payload];
      const created = incoming.map((row) => {
        const stored = { id: String(nextId++), ...row };
        tables[this.table].push(stored);
        return stored;
      });
      return Promise.resolve({ data: created.map((row) => project(row, this.columns)), error: null });
    }

    if (this.operation === 'update') {
      const updated = [];
      for (const row of tables[this.table]) {
        if (this.filters.every((filter) => row[filter.column] === filter.value)) {
          Object.assign(row, this.payload);
          updated.push(row);
        }
      }
      return Promise.resolve({ data: updated.map((row) => project(row, this.columns)), error: null });
    }

    if (this.operation === 'delete') {
      const remaining = tables[this.table].filter((row) =>
        !this.filters.every((filter) => row[filter.column] === filter.value));
      tables[this.table] = remaining;
      return Promise.resolve({ data: null, error: null });
    }

    const rows = matched().map((row) => project(row, this.columns));
    if (this.single === 'maybe') {
      return Promise.resolve({ data: rows[0] ?? null, error: null });
    }
    if (this.single === 'single') {
      if (rows.length !== 1) return Promise.resolve({ data: null, error: { message: 'row count', code: 'PGRST116' } });
      return Promise.resolve({ data: rows[0], error: null });
    }
    return Promise.resolve({ data: rows, error: null });
  }
}

export const supabase = {
  from(table) {
    if (!tables[table]) tables[table] = [];
    return new Query(table);
  },
};

export function readApiKeyRows() {
  return tables.api_keys.map((row) => ({ ...row }));
}

export function resetApiKeyStore() {
  tables.api_keys = [];
  tables.users = [];
  nextId = 1;
}
