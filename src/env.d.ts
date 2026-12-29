declare namespace App {
  interface Locals {
    user: import('./lib/auth.ts').User;
    ip: string | null;
    /** A page bringing itself up to date, and not something a person did. */
    live: boolean;
  }
}
