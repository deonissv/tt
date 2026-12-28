import { Module } from '@nestjs/common';
import { CaslModule } from '../casl/casl.module';
import { GamesModule } from '../games/games.module';
import { SimulationFactory } from '../simulation/simulation.factory';
import { RoomsController } from './rooms.controller';
import { RoomsService } from './rooms.service';
import { AssetUrlService } from './asset-url.service';
import { InMemoryRoomRegistry, RoomRegistry } from './room-registry';
import { RoomServerFactory } from './room-server.factory';

@Module({
  imports: [GamesModule, CaslModule],
  providers: [
    RoomsService,
    AssetUrlService,
    RoomServerFactory,
    SimulationFactory,
    { provide: RoomRegistry, useClass: InMemoryRoomRegistry },
  ],
  controllers: [RoomsController],
  exports: [RoomsService, RoomRegistry],
})
export class RoomsModule {}
