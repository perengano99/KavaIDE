import { type CSSProperties, useEffect, useState } from "react";
import { projectAvatarColor, projectInitials } from "../utils/projectAvatar";

export interface ProjectThumbnailProps {
  name: string;
  thumbnailUrl?: string | null;
  size?: "sm" | "md" | "lg";
}

export function ProjectThumbnail({
  name,
  thumbnailUrl,
  size = "sm",
}: ProjectThumbnailProps) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [thumbnailUrl]);

  if (thumbnailUrl && !imgFailed)
    return (
      <span className={`project-thumb ${size} has-image`}>
        <img
          src={thumbnailUrl}
          alt={name}
          onError={() => setImgFailed(true)}
        />
      </span>
    );

  const accent = projectAvatarColor(name);
  return (
    <span
      className={`project-thumb ${size}`}
      style={{ "--thumb-accent": accent } as CSSProperties}
    >
      {projectInitials(name)}
    </span>
  );
}
