'use server';

import { and, eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';

import { assertAuthWrite } from '@/lib/actions/_shared/access';
import { actionFailure } from '@/lib/actions/_shared/errors';
import { db } from '@/lib/db';
import { categories } from '@/lib/db/schema';
import { ForbiddenError, NotFoundError } from '@/lib/utils/error';
import { type CreateCategoryInput, createCategorySchema } from '@/lib/validations/category';
import { type ActionResult } from '@/types';

import type { Category } from '@/lib/db/schema/categories';

const revalidate = () => revalidatePath('/', 'layout');

const toSlug = (name: string) =>
  name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

export const createCategoryAction = async (
  input: CreateCategoryInput
): Promise<ActionResult<Category>> => {
  const parsed = createCategorySchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' };
  }

  try {
    const { userId } = await assertAuthWrite();
    const data = parsed.data;

    const category = await db.transaction(async (tx) => {
      // A parent category must be the caller's own or a shared system default;
      // otherwise a category tree could be grafted onto a stranger's rows.
      if (data.parentId) {
        const parent = await tx.query.categories.findFirst({
          where: and(eq(categories.id, data.parentId), eq(categories.userId, userId)),
        });
        if (!parent) throw new NotFoundError('Parent category');
      }

      const [created] = await tx
        .insert(categories)
        .values({
          userId,
          name: data.name,
          slug: toSlug(data.name),
          type: data.type,
          color: data.color,
          icon: data.icon,
          parentId: data.parentId ?? null,
          isSystem: false,
        })
        .returning();

      return created;
    });

    if (!category) return { success: false, error: 'Failed to create category' };

    revalidate();
    return { success: true, data: category };
  } catch (error) {
    return actionFailure(error, 'Failed to create category', 'createCategoryAction');
  }
};

export const deleteCategoryAction = async (id: string): Promise<ActionResult<{ id: string }>> => {
  try {
    const { userId } = await assertAuthWrite();

    const existing = await db.query.categories.findFirst({
      where: and(eq(categories.id, id), eq(categories.userId, userId)),
    });
    if (!existing) {
      // Distinguish "system category" from "not yours" without confirming the
      // existence of another user's private category.
      const system = await db.query.categories.findFirst({
        where: and(eq(categories.id, id), eq(categories.isSystem, true)),
      });
      if (system) throw new ForbiddenError('Cannot delete system categories');
      return { success: false, error: 'Category not found' };
    }

    await db.delete(categories).where(and(eq(categories.id, id), eq(categories.userId, userId)));

    revalidate();
    return { success: true, data: { id } };
  } catch (error) {
    return actionFailure(error, 'Failed to delete category', 'deleteCategoryAction');
  }
};
