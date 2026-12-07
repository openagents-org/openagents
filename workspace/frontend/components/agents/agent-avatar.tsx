import Avatar from 'boring-avatars';
import { cn } from '@/lib/utils';
import { availabilityDotClass, type AgentAvailability } from '@/lib/collab';

const OA_PALETTE = ['#6366F1', '#8B5CF6', '#06B6D4', '#10B981', '#F59E0B'];

// The built-in Yumi assistant has a fixed brand avatar instead of a generated
// one. Its agent name is reserved/unique (provider "openagents"), so matching
// on the name is sufficient to identify it wherever an avatar is rendered.
const YUMI_AVATAR_SRC = '/yumi-avatar.png';
const isYumi = (name: string) => (name || '').toLowerCase() === 'yumi';

interface AgentAvatarProps {
  name: string;
  size?: number;
  status?: string;
  /** Takes over from `status` for the dot: the full availability, health check included. */
  availability?: AgentAvailability;
  showStatus?: boolean;
  className?: string;
  square?: boolean;
}

export function AgentAvatar({ name, size = 28, status, availability, showStatus = false, className, square = false }: AgentAvatarProps) {
  return (
    <div className={cn('relative shrink-0', className)} style={{ width: size, height: size }}>
      <div className={cn(square ? 'rounded-lg' : 'rounded-full', 'overflow-hidden')} style={{ width: size, height: size }}>
        {isYumi(name) ? (
          <img
            src={YUMI_AVATAR_SRC}
            alt="Yumi"
            width={size}
            height={size}
            className="size-full object-cover"
            draggable={false}
          />
        ) : (
          <Avatar name={name} size={size} variant="beam" colors={OA_PALETTE} square={square} />
        )}
      </div>
      {showStatus && (
        <span className={cn(
          'absolute -bottom-0.5 -right-0.5 rounded-full border-2 border-background',
          size >= 28 ? 'size-2.5' : 'size-2',
          // Same dots for everyone: green online, amber waiting for a person
          // (a pending approval), grey offline.
          availability ? availabilityDotClass(availability)
            : status === 'online' ? 'bg-success'
            : status === 'waiting' ? 'bg-warning ring-2 ring-warning/30'
            : 'bg-muted-foreground/40'
        )} />
      )}
    </div>
  );
}
