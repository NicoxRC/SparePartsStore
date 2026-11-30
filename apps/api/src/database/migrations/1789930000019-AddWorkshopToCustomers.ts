import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddWorkshopToCustomers1789930000019 implements MigrationInterface {
  name = 'AddWorkshopToCustomers1789930000019';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "customers" ADD "workshop" character varying(255)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "customers" DROP COLUMN "workshop"`);
  }
}
