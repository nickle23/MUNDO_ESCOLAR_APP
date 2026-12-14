-- Ejecutar en BD existente para guardar varias direcciones de contacto del cliente
USE MUNDO_ESCOLAR;
GO
IF COL_LENGTH('dbo.CLIENTES','DIRECCIONES_JSON') IS NULL
  ALTER TABLE dbo.CLIENTES ADD DIRECCIONES_JSON NVARCHAR(MAX) NULL;
GO
