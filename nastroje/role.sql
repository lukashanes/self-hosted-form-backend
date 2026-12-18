-- Spouští se jen při prvním založení svazku PostgreSQL.
\getenv heslo BRANA_HESLO
CREATE ROLE brana LOGIN PASSWORD :'heslo';
GRANT CONNECT ON DATABASE brana TO brana;
GRANT USAGE, CREATE ON SCHEMA public TO brana;
