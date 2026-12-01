import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';
import type { RoomPermissions } from '@tt/actions';

export class RoomPermissionsDto implements RoomPermissions {
  @ApiProperty()
  @IsBoolean()
  move: boolean;

  @ApiProperty()
  @IsBoolean()
  draw: boolean;

  @ApiProperty()
  @IsBoolean()
  flip: boolean;

  @ApiProperty()
  @IsBoolean()
  rotate: boolean;

  @ApiProperty()
  @IsBoolean()
  roll: boolean;

  @ApiProperty()
  @IsBoolean()
  shuffle: boolean;
}
