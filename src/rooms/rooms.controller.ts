import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Res,
  UploadedFile,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ReorderMediaDto } from '../media/dto/reorder-media.dto';
import type { UploadedMediaFile } from '../media/media.service';
import {
  UploadPropertyMedia,
  UploadStoryMedia,
} from '../media/upload-media.decorator';
import { CurrentUser } from '../users/current-user.decorator';
import { CreateRoomDto } from './dto/create-room.dto';
import { UpdateRoomDto } from './dto/update-room.dto';
import { RoomStoryService } from './room-story.service';
import { RoomsService } from './rooms.service';

type User = AuthenticatedRequest['user'];

@Controller('owner')
@UseGuards(JwtAuthGuard)
export class RoomsController {
  constructor(
    private readonly roomsService: RoomsService,
    private readonly roomStoryService: RoomStoryService,
  ) {}

  @Post('properties/:propertyId/rooms')
  create(
    @CurrentUser() user: User,
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Body() dto: CreateRoomDto,
  ) {
    return this.roomsService.create(user.id, propertyId, dto);
  }

  @Get('rooms/summary')
  summary(@CurrentUser() user: User) {
    return this.roomsService.summary(user.id);
  }

  @Get('rooms/stories')
  listStories(@CurrentUser() user: User) {
    return this.roomStoryService.listOwned(user.id);
  }

  @Get('rooms/:roomId')
  get(
    @CurrentUser() user: User,
    @Param('roomId', ParseUUIDPipe) roomId: string,
  ) {
    return this.roomsService.get(user.id, roomId);
  }

  @Patch('rooms/:roomId')
  update(
    @CurrentUser() user: User,
    @Param('roomId', ParseUUIDPipe) roomId: string,
    @Body() dto: UpdateRoomDto,
  ) {
    return this.roomsService.update(user.id, roomId, dto);
  }

  @Delete('rooms/:roomId')
  async remove(
    @CurrentUser() user: User,
    @Param('roomId', ParseUUIDPipe) roomId: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const { archived } = await this.roomsService.remove(user.id, roomId);
    if (!archived) {
      response.status(HttpStatus.NO_CONTENT);
      return;
    }
    return { archived };
  }

  @Post('rooms/:roomId/media')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @UploadPropertyMedia()
  addMedia(
    @CurrentUser() user: User,
    @Param('roomId', ParseUUIDPipe) roomId: string,
    @UploadedFile() file: UploadedMediaFile | undefined,
  ) {
    return this.roomsService.addMedia(user.id, roomId, file);
  }

  @Put('rooms/:roomId/media/order')
  reorderMedia(
    @CurrentUser() user: User,
    @Param('roomId', ParseUUIDPipe) roomId: string,
    @Body() dto: ReorderMediaDto,
  ) {
    return this.roomsService.reorderMedia(user.id, roomId, dto);
  }

  @Delete('rooms/:roomId/media/:mediaId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeMedia(
    @CurrentUser() user: User,
    @Param('roomId', ParseUUIDPipe) roomId: string,
    @Param('mediaId', ParseUUIDPipe) mediaId: string,
  ) {
    return this.roomsService.removeMedia(user.id, roomId, mediaId);
  }

  @Post('rooms/:roomId/story/media')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @UploadStoryMedia()
  addStoryMedia(
    @CurrentUser() user: User,
    @Param('roomId', ParseUUIDPipe) roomId: string,
    @UploadedFile() file: UploadedMediaFile | undefined,
  ) {
    return this.roomStoryService.addMedia(user.id, roomId, file);
  }

  @Delete('rooms/:roomId/story/media/:mediaId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeStoryMedia(
    @CurrentUser() user: User,
    @Param('roomId', ParseUUIDPipe) roomId: string,
    @Param('mediaId', ParseUUIDPipe) mediaId: string,
  ) {
    return this.roomStoryService.removeMedia(user.id, roomId, mediaId);
  }
}
