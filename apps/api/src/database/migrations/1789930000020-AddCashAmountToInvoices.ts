import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCashAmountToInvoices1789930000020 implements MigrationInterface {
  name = 'AddCashAmountToInvoices1789930000020';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "invoices" ADD "cash_amount" numeric(12,2)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "invoices" DROP COLUMN "cash_amount"`);
  }
}
