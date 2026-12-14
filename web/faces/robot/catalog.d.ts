// Types for web/faces/robot/catalog.js, imported statically by src/server/nadi/bots/bots.ts.
export type RobotStyle = "classic" | "terminal" | "buddy";
export type AvatarStyle = "noid" | RobotStyle;
export type RobotShell = "color" | "white";
export type RobotEyes = "bars" | "wide" | "dots";
export type PickableAccessory =
    "none" | "crown" | "headset" | "cap" | "glasses" | "wizard" | "beanie" | "antenna";
export type RobotAccessory = PickableAccessory | "om";

export type StoredAvatar = {
    style: AvatarStyle;
    shell?: RobotShell;
    accessory?: RobotAccessory;
    eyes?: RobotEyes;
    animated?: boolean;
};

export type ResolvedAvatar =
    | { kind: "noid"; style: "noid"; color: string; animated: boolean }
    | {
          kind: "robot";
          style: RobotStyle;
          shell: RobotShell;
          accessory: RobotAccessory;
          eyes: RobotEyes;
          animated: boolean;
          color: string;
      };

export declare const ROBOT_STYLES: readonly RobotStyle[];
export declare const AVATAR_STYLES: readonly AvatarStyle[];
export declare const ROBOT_SHELLS: readonly RobotShell[];
export declare const ROBOT_EYES: readonly RobotEyes[];
export declare const PICKABLE_ACCESSORIES: readonly PickableAccessory[];
export declare const ROBOT_ACCESSORIES: readonly RobotAccessory[];
export declare const EXCLUSIVE_ACCESSORIES: ReadonlySet<string>;

export declare function pickRobotEyes(value: unknown): RobotEyes | undefined;
export declare function resolveColor(color?: unknown, id?: string): string;
export declare function deriveRobot(id?: string): {
    style: RobotStyle;
    shell: RobotShell;
    accessory: PickableAccessory;
    animated: true;
};
export declare function resolveAvatar(input?: {
    id?: string;
    color?: unknown;
    avatar?: unknown;
    main?: boolean;
}): ResolvedAvatar;
export declare function buildAvatarPayload(
    profile?: { id?: string; color?: unknown; avatar?: unknown; main?: boolean },
    patch?: Partial<StoredAvatar>,
): StoredAvatar;
