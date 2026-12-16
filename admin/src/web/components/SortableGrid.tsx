import { DndContext, KeyboardSensor, MouseSensor, TouchSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { ReactNode } from 'react';
import type { Photo } from '../../shared/api';
import { Thumb } from './Thumb';

export function reorder(ids: string[], from: string, to: string): string[] {
  const a = ids.indexOf(from);
  const b = ids.indexOf(to);
  return a < 0 || b < 0 || a === b ? ids : arrayMove(ids, a, b);
}

function Tile({ photo, index, onRemove }: { photo: Photo; index: number; onRemove?: () => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: photo.id });
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={`group relative ${isDragging ? 'z-10 opacity-70' : ''}`}>
      <div
        {...attributes}
        {...listeners}
        aria-label={`${photo.title || photo.id}, position ${index + 1}. Press space to pick up, arrow keys to move, space to drop.`}
        className="cursor-grab overflow-hidden rounded-md active:cursor-grabbing"
      >
        <Thumb photo={photo} aspect="aspect-square" />
      </div>
      <span className="pointer-events-none absolute left-1.5 top-1.5 rounded bg-black/70 px-1.5 text-[11px] font-bold tabular-nums">{index + 1}</span>
      {onRemove && (
        <button type="button" onClick={onRemove} aria-label={`Remove ${photo.title || photo.id} from the carousel`} className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded bg-black/70 text-ink hover:bg-danger hover:text-black">
          ✕
        </button>
      )}
    </li>
  );
}

export function SortableGrid({ photos, onChange, onRemove, empty }: { photos: Photo[]; onChange: (ids: string[]) => void; onRemove?: (id: string) => void; empty?: ReactNode }) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const ids = photos.map((p) => p.id);
  const onDragEnd = (e: DragEndEvent) => {
    if (e.over) onChange(reorder(ids, String(e.active.id), String(e.over.id)));
  };
  if (photos.length === 0) return <>{empty}</>;
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <SortableContext items={ids} strategy={rectSortingStrategy}>
        <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8">
          {photos.map((p, i) => (
            <Tile key={p.id} photo={p} index={i} onRemove={onRemove ? () => onRemove(p.id) : undefined} />
          ))}
        </ul>
      </SortableContext>
    </DndContext>
  );
}
