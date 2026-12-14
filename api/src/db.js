import sql from 'mssql';
import dotenv from 'dotenv';

dotenv.config();

const config = {
  server: process.env.DB_SERVER || 'localhost\\SQLEXPRESS',
  port: Number(process.env.DB_PORT || 1433),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'MUNDO_ESCOLAR',
  options: {
    encrypt: String(process.env.DB_ENCRYPT || 'false') === 'true',
    trustServerCertificate: String(process.env.DB_TRUST_SERVER_CERT || 'true') === 'true',
  },
  pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
};

let poolPromise;
let schemaPromise;

async function ensureSchema(pool) {
  if (schemaPromise) return schemaPromise;
  schemaPromise = (async () => {
    const stmts = [
      "IF COL_LENGTH('dbo.CLIENTES','ZONA') IS NULL ALTER TABLE dbo.CLIENTES ADD ZONA NVARCHAR(150) NULL",
      "IF COL_LENGTH('dbo.CLIENTES','TELEFONOS_JSON') IS NULL ALTER TABLE dbo.CLIENTES ADD TELEFONOS_JSON NVARCHAR(MAX) NULL",
      "IF COL_LENGTH('dbo.CLIENTES','DIRECCIONES_JSON') IS NULL ALTER TABLE dbo.CLIENTES ADD DIRECCIONES_JSON NVARCHAR(MAX) NULL",
      "IF COL_LENGTH('dbo.CLIENTES','FECHA_CUMPLEANOS') IS NULL ALTER TABLE dbo.CLIENTES ADD FECHA_CUMPLEANOS DATE NULL",
      "IF COL_LENGTH('dbo.CLIENTES','ID_VENDEDOR') IS NULL ALTER TABLE dbo.CLIENTES ADD ID_VENDEDOR NVARCHAR(50) NULL",
      "IF COL_LENGTH('dbo.CLIENTES','NOTAS') IS NULL ALTER TABLE dbo.CLIENTES ADD NOTAS NVARCHAR(500) NULL",
      "IF COL_LENGTH('dbo.ENTREGAS','ZONA') IS NULL ALTER TABLE dbo.ENTREGAS ADD ZONA NVARCHAR(150) NULL",
      "IF COL_LENGTH('dbo.ENTREGAS','VEND') IS NULL ALTER TABLE dbo.ENTREGAS ADD VEND NVARCHAR(100) NULL",
      "IF COL_LENGTH('dbo.ENTREGAS','OBSERVACION') IS NULL ALTER TABLE dbo.ENTREGAS ADD OBSERVACION NVARCHAR(MAX) NULL",
      "IF COL_LENGTH('dbo.ENTREGAS','AGREGADOS_JSON') IS NULL ALTER TABLE dbo.ENTREGAS ADD AGREGADOS_JSON NVARCHAR(MAX) NULL",
      "IF COL_LENGTH('dbo.ENTREGAS','VENCE_DEUDA') IS NULL ALTER TABLE dbo.ENTREGAS ADD VENCE_DEUDA DATE NULL",
      "IF COL_LENGTH('dbo.ENTREGAS','ESTADO_ENTREGA') IS NULL ALTER TABLE dbo.ENTREGAS ADD ESTADO_ENTREGA NVARCHAR(30) NULL",
      "IF COL_LENGTH('dbo.VENDEDORES','DIRECCIONES_JSON') IS NULL ALTER TABLE dbo.VENDEDORES ADD DIRECCIONES_JSON NVARCHAR(MAX) NULL",
      "IF COL_LENGTH('dbo.VENDEDORES','TELEFONOS_JSON') IS NULL ALTER TABLE dbo.VENDEDORES ADD TELEFONOS_JSON NVARCHAR(MAX) NULL",
      "IF COL_LENGTH('dbo.VENDEDORES','FECHA_CUMPLEANOS') IS NULL ALTER TABLE dbo.VENDEDORES ADD FECHA_CUMPLEANOS DATE NULL",
      "IF COL_LENGTH('dbo.USUARIOS','TELEFONO') IS NULL ALTER TABLE dbo.USUARIOS ADD TELEFONO NVARCHAR(50) NULL",
      "IF COL_LENGTH('dbo.USUARIOS','TELEFONOS_JSON') IS NULL ALTER TABLE dbo.USUARIOS ADD TELEFONOS_JSON NVARCHAR(MAX) NULL",
      "IF COL_LENGTH('dbo.USUARIOS','DIRECCION') IS NULL ALTER TABLE dbo.USUARIOS ADD DIRECCION NVARCHAR(300) NULL",
      "IF COL_LENGTH('dbo.USUARIOS','DIRECCIONES_JSON') IS NULL ALTER TABLE dbo.USUARIOS ADD DIRECCIONES_JSON NVARCHAR(MAX) NULL",
      "IF COL_LENGTH('dbo.USUARIOS','FECHA_CUMPLEANOS') IS NULL ALTER TABLE dbo.USUARIOS ADD FECHA_CUMPLEANOS DATE NULL"
    ];
    for (const q of stmts) {
      try { await pool.request().query(q); }
      catch (e) { console.warn('[db] ensureSchema:', e.message); }
    }
    console.log('[db] schema verificado');
  })().catch((e) => {
    schemaPromise = null;
    console.warn('[db] ensureSchema error', e.message);
  });
  return schemaPromise;
}

export function getPool() {
  if (!poolPromise) {
    poolPromise = sql.connect(config).then(async (pool) => {
      console.log('[db] conectado a SQL Server');
      await ensureSchema(pool);
      return pool;
    }).catch((err) => {
      poolPromise = null;
      console.error('[db] error de conexión', err.message);
      throw err;
    });
  }
  return poolPromise;
}

export { sql };
