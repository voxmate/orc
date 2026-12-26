// Audio games in which the player walks through a place and finds their way by ear.

export * from "./spatial/types";

export {SpatialWorld} from "./spatial/SpatialWorld";
export type {IPose, ISpatialWorldOptions} from "./spatial/SpatialWorld";
export {SpatialWorldActivity} from "./spatial/SpatialWorldActivity";
export type {IWaitingTexts} from "./spatial/SpatialWorldActivity";
export type {IControllerHost, SpatialWorldController} from "./spatial/SpatialWorldController";

export {CompassWalkUx} from "./spatial/CompassWalkUx";
export {ExploratoryPlaneUx} from "./spatial/ExploratoryPlaneUx";
export {SwipeTurnUx} from "./spatial/SwipeTurnUx";

export {PLAYER} from "./spatial/player";
export {describeSight} from "./spatial/describing";
export type {IConversation, SoundPlace, SpatialAudioDirector, VoiceMode} from "./spatial/SpatialAudioDirector";

// For checking a map and a day without playing them.
export {RouteFinder} from "./spatial/RouteFinder";
export type {IRoute, RouteResult} from "./spatial/RouteFinder";
export {ScheduleRunner} from "./spatial/ScheduleRunner";
export type {IPassage, IStage} from "./spatial/ScheduleRunner";
export {WorldClock} from "./spatial/WorldClock";
export {middleOf, WorldMap} from "./spatial/WorldMap";
