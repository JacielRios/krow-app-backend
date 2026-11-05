import { Module } from '@nestjs/common';
import { DriversService } from './application/drivers.service.js';
import { DriversController } from './presentation/drivers.controller.js';

@Module({
  controllers: [DriversController],
  providers: [DriversService],
})
export class DriversModule {}
