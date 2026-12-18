import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import sql from 'mssql';

const root = 'C:/Users/nix_n/OneDrive/Escritorio/MUNDO_ESCOLAR_APP';
dotenv.config({ path: path.join(root, 'api/.env') });

const base = {
  server: process.env.DB_SERVER || 'localhost',
  port: Number(process.env.DB_PORT || 1433),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  options: {
    encrypt: String(process.env.DB_ENCRYPT || 'false') === 'true',
    trustServerCertificate: String(process.env.DB_TRUST_SERVER_CERT || 'true') === 'true',
  },
  pool: { max: 5, min: 0, idleTimeoutMillis: 10000 },
};

const QA = 'MUNDO_ESCOLAR_QA';

async function runBatches(pool, text, label) {
  const batches = text.split(/^\s*GO\s*$/gim).map(s => s.trim()).filter(Boolean);
  for (let i = 0; i < batches.length; i++) {
    try {
      await pool.request().batch(batches[i]);
    } catch (e) {
      console.error(`[qa] ${label} batch ${i + 1} failed:`, e.message);
      throw e;
    }
  }
}

const qa = await sql.connect({ ...base, database: QA });
let schema = fs.readFileSync(path.join(root, 'sql/schema.sql'), 'utf8').replaceAll('MUNDO_ESCOLAR', QA);
await runBatches(qa, schema, 'schema');
let vend = fs.readFileSync(path.join(root, 'sql/migration_vendedores.sql'), 'utf8').replaceAll('MUNDO_ESCOLAR', QA);
await runBatches(qa, vend, 'vendedores');

// Seed base data
await qa.request().batch(`
  SET NOCOUNT ON;
  DELETE FROM dbo.USUARIOS;
  INSERT INTO dbo.USUARIOS (ID_USUARIO,NOMBRE,CONDUCTOR_HOJA,PIN,ROL,ACTIVO,PUEDE_COBRAR_DEUDAS,NOTAS,TELEFONO,TELEFONOS_JSON,DIRECCION,DIRECCIONES_JSON,FECHA_CUMPLEANOS)
  VALUES
    ('USR001',N'Admin QA','Admin QA','9999','ADMIN',1,1,N'Admin de pruebas','999111222',N'[{"tipo":"movil","numero":"999111222"}]',N'Av. Admin 123',N'[{"tipo":"casa","direccion":"Av. Admin 123"}]','1990-05-10'),
    ('USR002',N'Repartidor QA',N'REPARTO QA','1234','REPARTIDOR',1,1,N'Reparto de pruebas','988777666',N'[{"tipo":"movil","numero":"988777666"}]',N'Calle Reparto 456',N'[{"tipo":"casa","direccion":"Calle Reparto 456"}]','1992-08-20'),
    ('USR003',N'Repartidor Dos',N'REPARTO DOS','2345','REPARTIDOR',1,0,N'Sin cobro de deudas','977666555',NULL,NULL,NULL,NULL);

  DELETE FROM dbo.VENDEDORES;
  INSERT INTO dbo.VENDEDORES (ID_VENDEDOR,NOMBRE,TELEFONO,TELEFONOS_JSON,DIRECCION,DIRECCIONES_JSON,FECHA_CUMPLEANOS,ACTIVO,NOTAS)
  VALUES ('VEN001',N'Vendedor QA','955444333',N'[{"tipo":"movil","numero":"955444333"}]',N'Av. Vendedor 789',N'[{"tipo":"tienda","direccion":"Av. Vendedor 789"}]','1988-03-15',1,N'Vendedor de pruebas');

  DELETE FROM dbo.CLIENTES;
  INSERT INTO dbo.CLIENTES (ID_CLIENTE,NOMBRE,DIRECCION,ZONA,TELEFONO,TELEFONOS_JSON,DIRECCIONES_JSON,FECHA_CUMPLEANOS,ID_VENDEDOR,ACTIVO,SALDO_PENDIENTE,FECHA_ALTA,NOTAS)
  VALUES
    ('CLI0001',N'Cliente QA Uno',N'Av. Los Olivos 111',N'Norte',N'911222333',N'[{"tipo":"movil","numero":"911222333"},{"tipo":"casa","numero":"011444555"}]',N'[{"tipo":"casa","direccion":"Av. Los Olivos 111"},{"tipo":"trabajo","direccion":"Oficina Central 222"}]','2005-06-01','VEN001',1,0,CAST(SYSDATETIME() AS DATE),N'Cliente QA con datos completos'),
    ('CLI0002',N'Cliente QA Dos',N'Calle Las Flores 222',N'Sur',N'922333444',N'[{"tipo":"movil","numero":"922333444"}]',N'[{"tipo":"casa","direccion":"Calle Las Flores 222"}]','2010-12-25',NULL,1,0,CAST(SYSDATETIME() AS DATE),N'Cliente QA simple'),
    ('CLI0003',N'Cliente QA Tres',N'Jr. Comercio 333',N'Centro',NULL,NULL,NULL,NULL,NULL,1,0,CAST(SYSDATETIME() AS DATE),N'Cliente QA sin contactos');
`);
console.log('[qa] seed ready');
await qa.close();
